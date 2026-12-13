/**
 * Spotify 去广告 + 解锁 Premium（自包含单文件脚本）
 *
 * 依据 iOS Spotify 9.2.8.2985 真实抓包编写，覆盖：
 *   1) 去广告
 *      POST /ads/v3/ads?slots=...
 *      POST /ad-logic/prefetch
 *      POST /podcast-ap4p/leavebehinds/ads
 *   2) 解锁 Premium
 *      GET  /nebula/v1/configuration/attributes   ← 账号属性表（195 条）
 *
 * 本文件同时处理两类响应，按 URL 自动分派。
 */
var url = $request.url;
var method = $request.method;
var status = $response.status || $response.statusCode;
var isQuanX = typeof $task !== "undefined";
var raw = isQuanX ? new Uint8Array($response.bodyBytes) : $response.body;
// ===================================================================
//  广告处理（JSON）
// ===================================================================
function adsMain() {
    // Shadowrocket 在 binary-body-mode=1 下，即使是 JSON 响应
    // 也会以 ArrayBuffer / Uint8Array 形式提供，必须先转成字符串。
    var body = raw;
    if (typeof body === "undefined" || body === null || body === "") return null;
    if (typeof body !== "string") {
        try {
            body = bytesToUtf8(
                body instanceof Uint8Array ? body : new Uint8Array(body)
            );
        } catch (e) {
            console.log("[SpotifyAds] 字节流转字符串失败，跳过: " + e);
            return null;
        }
    }
    if (!body) return null;
    var obj;
    try {
        obj = JSON.parse(body);
    } catch (e) {
        console.log("[SpotifyAds] 响应非 JSON，跳过: " + e);
        return null;
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
        console.log("[SpotifyAds] 顶层非对象，跳过");
        return null;
    }
    function isAdArray(arr) {
        if (arr.length === 0) return true;
        for (var i = 0; i < arr.length; i++) {
            var it = arr[i];
            if (it && typeof it === "object" && !Array.isArray(it)) {
                if ("clickthrough" in it || "tracking_events" in it || "dummy" in it ||
                    ("id" in it && ("metadata" in it || "video" in it || "cover_art" in it))) {
                    return true;
                }
            }
        }
        return false;
    }
    function stripAds(node) {
        if (Array.isArray(node)) {
            for (var i = 0; i < node.length; i++) stripAds(node[i]);
            return node;
        }
        if (node && typeof node === "object") {
            var keys = Object.keys(node);
            for (var k = 0; k < keys.length; k++) {
                var key = keys[k], val = node[key];
                if (Array.isArray(val) && isAdArray(val)) { node[key] = []; continue; }
                if (key === "max_ads" || key === "max_length_seconds") { node[key] = 0; continue; }
                stripAds(val);
            }
        }
        return node;
    }
    if (url.indexOf("podcast-ap4p/leavebehinds/ads") !== -1) {
        obj.leavebehindAds = [];
        console.log("[SpotifyAds] 已清空 leavebehindAds");
    } else if (url.indexOf("ad-logic/prefetch") !== -1) {
        if (obj.pod) obj.pod = {};
        if (obj.fallback_decision) {
            obj.fallback_decision.max_ads = 0;
            obj.fallback_decision.max_length_seconds = 0;
        }
        if (obj.realtime_decision) {
            obj.realtime_decision.max_ads = 0;
            obj.realtime_decision.max_length_seconds = 0;
        }
        console.log("[SpotifyAds] 已清空 ad-logic/prefetch");
    } else if (url.indexOf("/ads/v3/ads") !== -1) {
        if (obj.pod && typeof obj.pod === "object") {
            var slots = Object.keys(obj.pod);
            for (var s = 0; s < slots.length; s++) obj.pod[slots[s]] = [];
        }
        stripAds(obj);
        console.log("[SpotifyAds] 已清空 /ads/v3/ads 槽位");
    } else {
        stripAds(obj);
        console.log("[SpotifyAds] 通用清理");
    }
    return JSON.stringify(obj);
}
// ===================================================================
//  Premium 解锁（protobuf）
// ===================================================================
var url = $request.url;
var method = $request.method;
var status = $response.status || $response.statusCode;
var isQuanX = typeof $task !== "undefined";
// binary-body-mode=1 时 Shadowrocket 通过 $response.body 提供 ArrayBuffer
var raw = isQuanX ? new Uint8Array($response.bodyBytes) : $response.body;
/* ================================================================== *
 * 精简 protobuf 读写
 * ================================================================== */
function readVarint(buf, pos) {
    var result = 0, shift = 0, b;
    do {
        if (pos >= buf.length) throw new Error("truncated varint");
        b = buf[pos++];
        result += (b & 0x7f) * Math.pow(2, shift);
        shift += 7;
    } while (b & 0x80);
    return { value: result, pos: pos };
}
function writeVarint(v) {
    var out = [];
    v = v >>> 0;
    while (v > 0x7f) {
        out.push((v & 0x7f) | 0x80);
        v >>>= 7;
    }
    out.push(v);
    return out;
}
function writeTagged(field, wire) {
    return writeVarint((field << 3) | wire);
}
function encodeString(field, s) {
    var utf8 = unescape(encodeURIComponent(s));
    var bytes = [];
    for (var i = 0; i < utf8.length; i++) bytes.push(utf8.charCodeAt(i) & 0xff);
    return writeTagged(field, 2).concat(writeVarint(bytes.length), bytes);
}
function encodeBool(field, v) {
    return writeTagged(field, 0).concat(writeVarint(v ? 1 : 0));
}
function encodeInt(field, v) {
    return writeTagged(field, 0).concat(writeVarint(v >>> 0));
}
function encodeMessage(field, bytes) {
    return writeTagged(field, 2).concat(writeVarint(bytes.length), bytes);
}
/* ================================================================== *
 * 解析属性表
 *   返回 { key: {kind:'bool'|'int'|'str', value:...}, ... }
 * ================================================================== */
function parseAttributes(buf) {
    var attrs = {};
    var pos = 0;
    while (pos < buf.length) {
        var keyRes = readVarint(buf, pos);
        var key = keyRes.value;
        pos = keyRes.pos;
        var field = key >>> 3;
        var wire = key & 7;
        if (wire === 0) {
            // 顶层出现裸 varint（异常但可能），跳过
            pos = readVarint(buf, pos).pos;
            continue;
        }
        if (wire === 1) { pos += 8; continue; }
        if (wire === 5) { pos += 4; continue; }
        if (wire !== 2) throw new Error("unsupported wire type " + wire);
        var lenRes = readVarint(buf, pos);
        pos = lenRes.pos;
        var entry = buf.subarray(pos, pos + lenRes.value);
        pos += lenRes.value;
        if (field !== 1) continue;
        // 解析 entry
        var p = 0, attrKey = null, attrVal = null;
        while (p < entry.length) {
            var ek = readVarint(entry, p);
            var ef = ek.value >>> 3;
            var ew = ek.value & 7;
            p = ek.pos;
            if (ew === 2) {
                var el = readVarint(entry, p);
                p = el.pos;
                var sub = entry.subarray(p, p + el.value);
                p += el.value;
                if (ef === 1) {
                    attrKey = bytesToUtf8(sub);
                } else if (ef === 2) {
                    attrVal = parseAttrValue(sub);
                }
            } else if (ew === 0) {
                p = readVarint(entry, p).pos;
            } else if (ew === 5) {
                p += 4;
            } else if (ew === 1) {
                p += 8;
            } else {
                break;
            }
        }
        if (attrKey) attrs[attrKey] = attrVal;
    }
    return attrs;
}
function parseAttrValue(buf) {
    var p = 0;
    while (p < buf.length) {
        var k = readVarint(buf, p);
        var f = k.value >>> 3;
        var w = k.value & 7;
        p = k.pos;
        if (w === 0) {
            var v = readVarint(buf, p);
            p = v.pos;
            if (f === 2) return { kind: "bool", value: v.value !== 0 };
            if (f === 3) return { kind: "int", value: v.value };
        } else if (w === 2) {
            var l = readVarint(buf, p);
            p = l.pos;
            var s = buf.subarray(p, p + l.value);
            p += l.value;
            if (f === 4) return { kind: "str", value: bytesToUtf8(s) };
        } else if (w === 5) {
            p += 4;
        } else if (w === 1) {
            p += 8;
        } else {
            break;
        }
    }
    return null;
}
function bytesToUtf8(bytes) {
    var s = "";
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    try {
        return decodeURIComponent(escape(s));
    } catch (e) {
        return s;
    }
}
/* ================================================================== *
 * 序列化属性表
 * ================================================================== */
function encodeAttributes(attrs) {
    var out = [];
    var keys = Object.keys(attrs);
    for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        var attr = attrs[key];
        if (!attr) continue;
        var valueBytes;
        if (attr.kind === "bool") {
            valueBytes = encodeBool(2, attr.value);
        } else if (attr.kind === "int") {
            valueBytes = encodeInt(3, attr.value);
        } else {
            valueBytes = encodeString(4, String(attr.value));
        }
        var entry = encodeString(1, key).concat(encodeMessage(2, valueBytes));
        out = out.concat(encodeMessage(1, entry));
    }
    return new Uint8Array(out);
}
/* ================================================================== *
 * Premium 属性覆盖表
 *
 * 只列出 free / premium 之间存在差异的字段。
 * 未列出的字段保持服务端原值，最大限度保持兼容。
 * ================================================================== */
function premiumOverrides() {
    return {
        // ── 身份 ──
        "type": { kind: "str", value: "premium" },
        "catalogue": { kind: "str", value: "premium" },
        "name": { kind: "str", value: "Spotify Premium" },
        "player-license": { kind: "str", value: "premium" },
        "financial-product": { kind: "str", value: "pr:premium,tc:0" },
        // ── 广告总开关 ──
        "ads": { kind: "bool", value: false },
        "ad-formats-preroll-video": { kind: "bool", value: false },
        "ad-session-persistence": { kind: "bool", value: false },
        "nft-disabled": { kind: "str", value: "1" },
        // ── 播放能力 ──
        // 注意：on-demand 必须为 true，否则免费账号无法任意点播、
        //       会退化成只能随机播放。
        "on-demand": { kind: "bool", value: true },
        "streaming": { kind: "bool", value: true },
        // ★ 这里故意【不】覆盖以下几项，改动它们会导致跳歌 ★
        //   audio-quality / high-bitrate / streaming-rules
        //     决定客户端向服务端索要哪一档音质。本账号是真实 free 账号，
        //     服务端只下发 48~64 kbps（profile 14/5/20），并且只对这些
        //     码流签发解密密钥。一旦声明成 premium 档，客户端会去要
        //     256+ kbps 的流，服务端不签发密钥 → 解密失败 →
        //     播放 5~10 秒后自动跳歌并无限循环。
        //   obfuscate-restricted-tracks
        //     会把受限曲目标记为不可播，免费账号下同样会触发跳歌。
        //   音质请在 App 内选择「自动」或「高」。
        // ── 离线 ──
        // ★ 同样不覆盖离线相关字段 ★
        //   offline / offline-backup / key-caching-auto-offline 会让客户端
        //   去申请「可离线持久化」的密钥。free 账号服务端不签发，
        //   客户端拿不到密钥就会中断播放并跳歌。
        //   而且离线下载本来也依赖服务端授权，改了也不会真的能下载，
        //   所以这里全部保持原值。
        // ── 随机播放（premium 为纯随机）──
        "shuffle": { kind: "bool", value: false },
        "shuffle-algorithm": { kind: "str", value: "RANDOM" },
        "smart-shuffle": { kind: "str", value: "AVAILABLE" },
        "pick-and-shuffle": { kind: "bool", value: false },
        // ── 社交 / Jam ──
        "social-session": { kind: "bool", value: true },
        "social-session-free-tier": { kind: "bool", value: false },
        "jam-social-session": { kind: "str", value: "EXPANDED" },
        // ── 其他能力位 ──
        "mobile": { kind: "bool", value: true },
        "libspotify": { kind: "bool", value: true },
        "your-library-tags": { kind: "bool", value: true },
        "mixing-tools": { kind: "str", value: "EDIT" },
        "is-euterpe": { kind: "bool", value: true },
        "is-thalia": { kind: "bool", value: true },
        "is-pigeon": { kind: "bool", value: true },
        "can_use_superbird": { kind: "bool", value: true },
        "has-audiobooks-subscription": { kind: "bool", value: true }
    };
}
/* ================================================================== *
 * 主流程
 * ================================================================== */
function premiumMain() {
    if (status !== 200 || method !== "GET") {
        console.log("[SpotifyPremium] 跳过: method=" + method + " status=" + status);
        return null;
    }
    if (!raw || !raw.length) {
        console.log("[SpotifyPremium] 响应体为空");
        return null;
    }
    var attrs;
    try {
        attrs = parseAttributes(raw);
    } catch (e) {
        console.log("[SpotifyPremium] 解析失败，原样放行: " + e);
        return null;
    }
    var count = Object.keys(attrs).length;
    if (count < 10) {
        console.log("[SpotifyPremium] 属性条目过少(" + count + ")，疑似非属性表，放行");
        return null;
    }
    // 确认这是账号属性表：必须含已知关键字段
    if (!attrs["type"] && !attrs["catalogue"] && !attrs["player-license"]) {
        console.log("[SpotifyPremium] 未找到账号属性特征字段，放行");
        return null;
    }
    console.log("[SpotifyPremium] 原 type=" + JSON.stringify(attrs["type"]) +
        " ads=" + JSON.stringify(attrs["ads"]));
    // 覆盖为 premium
    var overrides = premiumOverrides();
    var changed = 0;
    Object.keys(overrides).forEach(function (key) {
        var before = attrs[key];
        var after = overrides[key];
        attrs[key] = after;
        if (!before || before.value !== after.value || before.kind !== after.kind) changed++;
    });
    var encoded;
    try {
        encoded = encodeAttributes(attrs);
    } catch (e) {
        console.log("[SpotifyPremium] 编码失败，原样放行: " + e);
        return null;
    }
    console.log("[SpotifyPremium] 完成: 共 " + count + " 条属性，" +
        changed + " 条已改为 premium");
    return encoded;
}
// ===================================================================
//  分派
// ===================================================================
var output = null;
if (url.indexOf("/nebula/v1/configuration/attributes") !== -1) {
    output = premiumMain();
} else if (url.indexOf("/ads/v3/ads") !== -1 ||
           url.indexOf("ad-logic/prefetch") !== -1 ||
           url.indexOf("podcast-ap4p/leavebehinds/ads") !== -1) {
    var jsonOut = adsMain();
    output = jsonOut === null ? null : jsonOut;
} else {
    console.log("[Spotify] 未匹配的 URL: " + url);
}
if (!output) {
    $done({});
} else if (typeof output === "string") {
    $done({ body: output });
} else if (isQuanX) {
    $done({ bodyBytes: output.buffer.slice(output.byteOffset, output.byteOffset + output.byteLength) });
} else {
    $done({ body: output });
}
