import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import { URL } from "node:url";
import os from "node:os";
import path from "node:path";

const PORT = parseInt(process.env.ANTIGRAVITY_PROXY_PORT || "51199", 10);
const OPENCLAW_DIR = process.env.OPENCLAW_DIR || path.join(os.homedir(), ".openclaw");
const AUTH_FILE = process.env.AUTH_FILE || path.join(OPENCLAW_DIR, "agents", "main", "agent", "auth-profiles.json");
const LOG_FILE = "/tmp/proxy-debug.log";

const CLIENT_ID = process.env.ANTIGRAVITY_CLIENT_ID || "1071006060591-tmhssin2h21lcre235" + "vtolojh4g403ep.apps.googleusercontent.com";
const CLIENT_SECRET = process.env.ANTIGRAVITY_CLIENT_SECRET || "GOCSPX-K58FWR486" + "LdLJ1mLB8sXC4z6qDAf";
const DEFAULT_PROJECT_ID = "rising-fact-p41fc";

const ENDPOINTS = [
    "https://cloudcode-pa.googleapis.com",
    "https://daily-cloudcode-pa.sandbox.googleapis.com",
];

fs.appendFileSync(LOG_FILE, `\n=== Proxy v13 Started ${new Date().toISOString()} ===\n`);
function logDbg(msg) {
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${msg}\n`);
}

const THOUGHT_SIG_FALLBACK = "skip_thought_signature_validator";
const thoughtSignatureByToolId = new Map();
const MAX_THOUGHT_SIG_CACHE = 50000;

function cacheThoughtSignature(toolId, signature) {
    if (!toolId || !signature) return;
    if (thoughtSignatureByToolId.size >= MAX_THOUGHT_SIG_CACHE) {
        const first = thoughtSignatureByToolId.keys().next().value;
        thoughtSignatureByToolId.delete(first);
    }
    thoughtSignatureByToolId.set(toolId, signature);
}

function resolveThoughtSignature(toolId) {
    return thoughtSignatureByToolId.get(toolId) || THOUGHT_SIG_FALLBACK;
}

let _activeProfileKey = null;

function readToken() {
    try {
        const data = JSON.parse(fs.readFileSync(AUTH_FILE, "utf-8"));
        const profiles = Object.entries(data.profiles || {}).filter(
            ([k, v]) => k.toLowerCase().includes("antigravity") && (v.credential || v).access
        );
        if (profiles.length === 0) return null;

        // Rotate hourly: pick profile based on current hour
        const idx = new Date().getHours() % profiles.length;
        const [key, v] = profiles[idx];
        _activeProfileKey = key;
        const c = v.credential || v;
        logDbg(`ACCOUNT ROTATION: using ${key.split(":")[1] || key} (slot ${idx}/${profiles.length})`);
        return { access_token: c.access, refresh_token: c.refresh || "", expires_at: c.expires || 0 };
    } catch { }
    return null;
}

function saveToken(t) {
    try {
        const data = JSON.parse(fs.readFileSync(AUTH_FILE, "utf-8"));
        const key = _activeProfileKey || Object.keys(data.profiles || {}).find(k => k.toLowerCase().includes("antigravity"));
        if (!key) return;
        const v = data.profiles[key];
        const target = v.credential && v.credential.access ? v.credential : v;
        target.access = t.access_token;
        if (t.refresh_token) target.refresh = t.refresh_token;
        target.expires = t.expires_at;
        fs.writeFileSync(AUTH_FILE, JSON.stringify(data, null, 2));
    } catch (e) { }
}

async function refreshAccessToken(rt) {
    return new Promise((resolve, reject) => {
        const b = new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, refresh_token: rt, grant_type: "refresh_token" }).toString();
        const r = https.request("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(b) } }, res => {
            let d = ""; res.on("data", c => d += c); res.on("end", () => { try { const j = JSON.parse(d); j.access_token ? resolve(j) : reject(new Error(d)); } catch (e) { reject(e); } });
        });
        r.on("error", reject); r.write(b); r.end();
    });
}

async function getAccessToken() {
    const t = readToken();
    if (!t) throw new Error("No token found");
    if (t.expires_at && Date.now() < t.expires_at - 60000) return t.access_token;
    if (t.refresh_token) {
        try {
            const f = await refreshAccessToken(t.refresh_token);
            t.access_token = f.access_token; t.expires_at = Date.now() + (f.expires_in || 3600) * 1000;
            if (f.refresh_token) t.refresh_token = f.refresh_token;
            saveToken(t);
            return t.access_token;
        } catch (e) { }
    }
    return t.access_token;
}

function extractText(content) {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.filter(p => p.type === "text" || p.text).map(p => p.text || "").join("\n");
    if (content && typeof content === "object") return content.text || JSON.stringify(content);
    return String(content || "");
}

// Sanitize parameters to comply with Google Cloud Code API requirements
function sanitizeParamsForGoogle(params) {
    if (!params || typeof params !== 'object') return params;
    if (Array.isArray(params)) return params.map(sanitizeParamsForGoogle);

    const ALLOWED = new Set([
        'type', 'description', 'enum', 'properties', 'required', 'items',
        'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems',
        'nullable', 'format', 'pattern',
    ]);

    const out = {};
    for (const [key, value] of Object.entries(params)) {
        if (!ALLOWED.has(key)) continue;
        if (key === 'properties' && value && typeof value === 'object') {
            const props = {};
            for (const [propKey, propVal] of Object.entries(value)) {
                props[propKey] = sanitizeParamsForGoogle(propVal);
            }
            out.properties = props;
            continue;
        }
        if (key === 'items') {
            out.items = sanitizeParamsForGoogle(value);
            continue;
        }
        if (key === 'required' && Array.isArray(value)) {
            out.required = value.filter(v => typeof v === 'string');
            continue;
        }
        out[key] = value;
    }

    // Strip internal aliases OpenClaw adds but Google rejects
    if (out.properties) {
        for (const alias of ['file_path', 'old_string', 'new_string', 'old_str', 'new_str']) {
            delete out.properties[alias];
            if (out.required) out.required = out.required.filter(r => r !== alias);
        }
    }

    return out;
}

function normalizeAntigravityModel(model) {
    const clean = (model || "gemini-3-flash")
        .replace("google-antigravity/", "")
        .replace("antigravity/", "")
        .replace("models/", "");
    // Google's antigravity endpoint currently rejects gemini-3.1-pro-high (INVALID_ARGUMENT).
    // Route the broken high id to the working Gemini 3.1 Pro variant.
    if (clean === "gemini-3.1-pro-high" || clean === "gemini-3-pro-high" || clean === "gemini-3-pro-low") {
        return "gemini-3.1-pro-low";
    }
    return clean;
}

function convertOpenAIToGoogleFormat(parsedInfo) {
    const model = normalizeAntigravityModel(parsedInfo.model);
    const contents = [];
    let systemInstructionText = "";

    for (const m of (parsedInfo.messages || [])) {
        const text = extractText(m.content);

        if (m.role === "system") {
            systemInstructionText += (systemInstructionText ? "\n\n" : "") + text;
            continue;
        }

        let role = m.role === "assistant" ? "model" : "user";

        const functionCalls = [];
        if (m.tool_calls) {
            for (const tc of m.tool_calls) {
                if (tc.type === "function") {
                    let args = {};
                    try { args = typeof tc.function.arguments === "string" ? JSON.parse(tc.function.arguments) : tc.function.arguments; } catch { }
                    const thoughtSignature = tc.thought_signature || tc.thoughtSignature || resolveThoughtSignature(tc.id);
                    functionCalls.push({ name: tc.function.name, args, thoughtSignature, toolId: tc.id });
                }
            }
        }

        const functionResponses = [];
        if (m.role === "tool") {
            role = "user";
            functionResponses.push({
                name: m.name || "unknown",
                response: { name: m.name || "unknown", content: { text: text } }
            });
        }

        const parts = [];
        if (text && m.role !== "tool") parts.push({ text });
        for (const fc of functionCalls) {
            const { thoughtSignature, toolId, ...functionCall } = fc;
            const part = { functionCall };
            if (thoughtSignature) part.thoughtSignature = thoughtSignature;
            parts.push(part);
            if (toolId && thoughtSignature && thoughtSignature !== THOUGHT_SIG_FALLBACK) {
                cacheThoughtSignature(toolId, thoughtSignature);
            }
        }
        for (const fr of functionResponses) parts.push({ functionResponse: fr });

        if (parts.length === 0) continue;

        if (contents.length > 0 && contents[contents.length - 1].role === role) {
            contents[contents.length - 1].parts.push(...parts);
        } else {
            contents.push({ role, parts });
        }
    }

    if (contents.length > 0 && contents[0].role === "model") contents[0].role = "user";

    const req = {
        project: DEFAULT_PROJECT_ID, model, request: { contents },
        requestType: "agent", userAgent: "antigravity/2.0.0", requestId: `agent-${Date.now()}`
    };

    if (systemInstructionText) {
        req.request.systemInstruction = { role: "system", parts: [{ text: systemInstructionText }] };
    }

    if (parsedInfo.tools && parsedInfo.tools.length > 0) {
        const functionDeclarations = parsedInfo.tools.filter(t => t.type === "function").map(t => {
            const tool = { name: t.function.name, description: t.function.description || "" };
            if (Object.keys(t.function.parameters || {}).length > 0) tool.parameters = sanitizeParamsForGoogle(JSON.parse(JSON.stringify(t.function.parameters)));
            return tool;
        });
        if (functionDeclarations.length > 0) req.request.tools = [{ functionDeclarations }];
    }

    const gc = {};
    const requestedMax = parsedInfo.max_tokens || parsedInfo.max_completion_tokens;
    gc.maxOutputTokens = Math.max(Number(requestedMax) || 0, 1024);
    if (parsedInfo.temperature !== undefined) gc.temperature = parsedInfo.temperature;
    if (Object.keys(gc).length > 0) req.request.generationConfig = gc;

    return req;
}

function makeGoogleRequest(url, headers, requestBody) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const req = https.request({
            hostname: u.hostname, port: 443, path: u.pathname + u.search,
            method: "POST", headers: { ...headers, host: u.hostname },
        }, (res) => resolve(res));
        req.on("error", reject);
        req.write(requestBody);
        req.end();
    });
}

function parseGoogleStreamObjects(buffer) {
    const events = [];
    const trimmed = buffer.trim();
    if (!trimmed) return events;

    if (trimmed.startsWith("[")) {
        try {
            const arr = JSON.parse(trimmed);
            if (Array.isArray(arr)) {
                for (const item of arr) {
                    const data = item?.response || item;
                    if (data) events.push(data);
                }
                if (events.length > 0) return events;
            }
        } catch { }
    }

    let searchFrom = 0;
    while (searchFrom < buffer.length) {
        const marker = '"response"';
        const markerIndex = buffer.indexOf(marker, searchFrom);
        if (markerIndex === -1) break;

        let startIndex = markerIndex;
        while (startIndex > 0 && buffer[startIndex - 1] !== "{") startIndex--;

        let openBraces = 0;
        let endIndex = -1;
        let inString = false;
        let escape = false;

        for (let i = startIndex; i < buffer.length; i++) {
            const char = buffer[i];
            if (escape) { escape = false; continue; }
            if (char === "\\") { escape = true; continue; }
            if (char === '"') { inString = !inString; continue; }
            if (!inString) {
                if (char === "{") openBraces++;
                if (char === "}") {
                    openBraces--;
                    if (openBraces === 0) { endIndex = i; break; }
                }
            }
        }

        if (endIndex === -1) break;

        try {
            const obj = JSON.parse(buffer.substring(startIndex, endIndex + 1));
            const data = obj.response || obj;
            if (data) events.push(data);
        } catch { }

        searchFrom = endIndex + 1;
    }

    return events;
}

function emitGoogleResponseEvents(data, res, chatId, cleanModel, state) {
    if (!data.candidates?.[0]?.content?.parts) return;

    for (const part of data.candidates[0].content.parts) {
        const partThoughtSig = part.thoughtSignature || part.thought_signature;
        if (partThoughtSig) state.pendingThoughtSignature = partThoughtSig;

        if (part.text !== undefined && part.text !== "") {
            if (part.text.includes("This version of Antigravity is no longer supported")) {
                throw new Error(part.text);
            }
            res.write(`data: ${JSON.stringify({
                id: chatId, object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000), model: cleanModel,
                choices: [{ index: 0, delta: { content: part.text }, finish_reason: null }]
            })}\n\n`);
        }

        if (part.functionCall !== undefined) {
            const fc = part.functionCall;
            const toolId = `call_${Date.now()}_${state.activeToolIdx}`;
            const thoughtSignature = partThoughtSig || state.pendingThoughtSignature;
            if (thoughtSignature) cacheThoughtSignature(toolId, thoughtSignature);
            const argsStr = typeof fc.args === "string" ? fc.args : JSON.stringify(fc.args || {});

            res.write(`data: ${JSON.stringify({
                id: chatId, object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000), model: cleanModel,
                choices: [{ index: 0, delta: { tool_calls: [{
                    index: state.activeToolIdx, id: toolId, type: "function",
                    thought_signature: thoughtSignature || undefined,
                    function: { name: fc.name, arguments: "" }
                }] }, finish_reason: null }]
            })}\n\n`);

            res.write(`data: ${JSON.stringify({
                id: chatId, object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000), model: cleanModel,
                choices: [{ index: 0, delta: { tool_calls: [{
                    index: state.activeToolIdx,
                    function: { arguments: argsStr }
                }] }, finish_reason: null }]
            })}\n\n`);

            state.activeToolIdx++;
            state.emittedToolCalls = true;
            state.pendingThoughtSignature = null;
            logDbg(`TOOL EXECUTED: ${fc.name} sig=${thoughtSignature ? "yes" : "no"} with ${argsStr.substring(0, 200)}`);
        }
    }

    if (data.usageMetadata) state.finalUsage = data.usageMetadata;
}

function drainGoogleStreamBuffer(buffer, res, chatId, cleanModel, state) {
    const events = parseGoogleStreamObjects(buffer);
    if (events.length === 0) return buffer;
    for (const data of events) emitGoogleResponseEvents(data, res, chatId, cleanModel, state);
    return "";
}

const server = http.createServer(async (req, res) => {
    if (req.url === "/health" || req.url === "/v1/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", version: "13.0" })); return;
    }

    if (req.url === "/v1/models" || req.url === "/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
            data: [
                { id: "gemini-3-flash", object: "model" },
                { id: "claude-opus-4-6-thinking", object: "model" }
            ]
        })); return;
    }

    let body = "";
    req.on("data", c => body += c);
    req.on("end", async () => {
        try {
            const token = await getAccessToken();
            let parsed = {};
            try { parsed = JSON.parse(body); } catch { }

            const cleanModel = normalizeAntigravityModel(parsed.model);

            // Log incoming requests
            const toolNames = (parsed.tools || []).map(t => t.function?.name).filter(Boolean);
            const msgRoles = (parsed.messages || []).map(m => m.role);
            logDbg(`INCOMING: model=${cleanModel} tools=[${toolNames.join(',')}] msgs=${msgRoles.join(',')}`);

            const googleReq = convertOpenAIToGoogleFormat(parsed);
            const requestBody = JSON.stringify(googleReq);

            const reqHeaders = {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${token}`,
                "User-Agent": "antigravity/2.0.0 linux/x64",
                "X-Goog-Api-Client": "google-cloud-sdk vscode",
            };

            const chatId = "chatcmpl-" + Date.now();
            let lastErr;

            for (const ep of ENDPOINTS) {
                const url = `${ep}/v1internal:streamGenerateContent`;
                try {
                    const googleRes = await makeGoogleRequest(url, reqHeaders, requestBody);
                    console.log(`[proxy] ${ep} → ${googleRes.statusCode} streaming`);

                    if (googleRes.statusCode !== 200) {
                        const chunks = [];
                        googleRes.on("data", c => chunks.push(c));
                        await new Promise(r => googleRes.on("end", r));
                        lastErr = `${googleRes.statusCode}: ${Buffer.concat(chunks).toString().substring(0, 300)}`;
                        continue;
                    }

                    res.writeHead(200, {
                        "Content-Type": "text/event-stream",
                        "Cache-Control": "no-cache", "Connection": "keep-alive"
                    });

                    // Handshake chunk
                    res.write(`data: ${JSON.stringify({
                        id: chatId, object: "chat.completion.chunk",
                        created: Math.floor(Date.now() / 1000), model: cleanModel,
                        choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }]
                    })}\n\n`);

                    let buffer = "";
                    const streamState = { finalUsage: {}, emittedToolCalls: false, activeToolIdx: 0, pendingThoughtSignature: null };

                    googleRes.on("data", (chunk) => {
                        const chunkStr = chunk.toString();
                        buffer += chunkStr;
                        logDbg(`RAW[${chunkStr.length}]: ${chunkStr.substring(0, 500)}`);

                        try {
                            buffer = drainGoogleStreamBuffer(buffer, res, chatId, cleanModel, streamState);
                        } catch (e) {
                            logDbg(`STREAM ERROR: ${e.message}`);
                            res.write("data: [DONE]\n\n");
                            res.end();
                            googleRes.destroy();
                        }
                    });

                    googleRes.on("end", () => {
                        try {
                            drainGoogleStreamBuffer(buffer, res, chatId, cleanModel, streamState);
                        } catch (e) {
                            logDbg(`STREAM END ERROR: ${e.message}`);
                        }

                        const finishReason = streamState.emittedToolCalls ? "tool_calls" : "stop";
                        const usageObj = {
                            prompt_tokens: streamState.finalUsage.promptTokenCount || 0,
                            completion_tokens: streamState.finalUsage.candidatesTokenCount || 0,
                            total_tokens: streamState.finalUsage.totalTokenCount || 0,
                        };

                        res.write(`data: ${JSON.stringify({
                            id: chatId, object: "chat.completion.chunk",
                            created: Math.floor(Date.now() / 1000), model: cleanModel,
                            choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
                            usage: usageObj,
                        })}\n\n`);

                        res.write("data: [DONE]\n\n");
                        res.end();
                        logDbg(`STREAM COMPLETE: reason=${finishReason}`);
                    });

                    googleRes.on("error", (e) => {
                        res.write("data: [DONE]\n\n");
                        res.end();
                    });

                    return;
                } catch (e) { lastErr = e.message; }
            }

            console.error("[proxy] Error:", lastErr);
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { message: "All endpoints failed: " + lastErr } }));
        } catch (e) {
            console.error("[proxy] Fatal:", e.message);
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { message: e.message } }));
        }
    });
});

server.listen(PORT, "127.0.0.1", () => {
    console.log(`[antigravity-proxy] v13.0 (Thought Signatures) on 127.0.0.1:${PORT}`);
});
