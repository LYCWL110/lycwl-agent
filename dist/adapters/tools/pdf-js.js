import { inflateSync } from "node:zlib";
const OBJECT_HEADER = /(?:^|[\r\n])[^\S\r\n]*(\d+)[^\S\r\n]+(\d+)[^\S\r\n]+obj\b/g;
const MAX_STREAM_BYTES = 8 * 1024 * 1024;
const MAX_DECODED_BYTES = 32 * 1024 * 1024;
const MAX_CMAP_ENTRIES = 65_536;
export function isEncryptedPdf(source) {
    return /\/Encrypt\s+\d+\s+\d+\s+R|\/Encrypt\s*<</u.test(source);
}
export function extractPdfText(bytes) {
    if (bytes.length === 0)
        return null;
    const source = bytes.toString("latin1");
    if (!source.startsWith("%PDF-"))
        return null;
    if (isEncryptedPdf(source))
        return null;
    const objects = parseObjects(source, bytes);
    if (objects.size === 0)
        return null;
    let remainingBytes = MAX_DECODED_BYTES;
    const streams = new Map();
    const decode = (object) => {
        const cached = streams.get(object);
        if (cached !== undefined)
            return cached;
        const result = decodeStream(object, Math.min(MAX_STREAM_BYTES, remainingBytes));
        if (result !== null)
            remainingBytes -= result.length;
        streams.set(object, result);
        return result;
    };
    expandObjectStreams(objects, decode);
    const pages = collectPageTree(source, objects);
    if (pages.length === 0)
        return null;
    const fonts = new Map();
    let remainingText = MAX_DECODED_BYTES;
    const pageTexts = pages.map((page) => {
        const text = extractPageText(page, objects, decode, fonts);
        remainingText -= text.length;
        if (remainingText < 0)
            throw new PdfParseLimitError();
        return text;
    });
    return { pageCount: pages.length, pages: pageTexts };
}
function parseObjects(source, bytes) {
    const objects = new Map();
    OBJECT_HEADER.lastIndex = 0;
    let match = OBJECT_HEADER.exec(source);
    while (match !== null) {
        const number = Number(match[1]);
        const bodyStart = match.index + match[0].length;
        const endObject = source.indexOf("endobj", bodyStart);
        if (endObject < 0)
            break;
        const stream = /(?:^|[\r\n])[^\S\r\n]*stream(\r\n|\r|\n)/u.exec(source.slice(bodyStart, bodyStart + 65536));
        if (stream === null || (stream.index ?? 0) + bodyStart > endObject) {
            objects.set(number, {
                number,
                dict: source.slice(bodyStart, endObject),
                stream: null,
            });
            OBJECT_HEADER.lastIndex = endObject + "endobj".length;
        }
        else {
            const dataStart = bodyStart + stream.index + stream[0].length;
            const endStream = source.indexOf("endstream", dataStart);
            if (endStream < 0)
                break;
            let dataEnd = endStream;
            while (dataEnd > dataStart && (source[dataEnd - 1] === "\n" || source[dataEnd - 1] === "\r"))
                dataEnd -= 1;
            objects.set(number, {
                number,
                dict: source.slice(bodyStart, bodyStart + stream.index),
                stream: bytes.subarray(dataStart, dataEnd),
            });
            OBJECT_HEADER.lastIndex = endStream + "endstream".length;
        }
        match = OBJECT_HEADER.exec(source);
    }
    return objects;
}
/** Object streams hold compressed objects that the regex pass cannot see. */
function expandObjectStreams(objects, decode) {
    for (const object of [...objects.values()]) {
        if (!/\/Type\s*\/ObjStm\b/u.test(object.dict) || object.stream === null)
            continue;
        const data = decode(object)?.toString("latin1");
        if (data === undefined)
            continue;
        const count = Number(/\/N\s+(\d+)/u.exec(object.dict)?.[1]);
        const first = Number(/\/First\s+(\d+)/u.exec(object.dict)?.[1]);
        if (!Number.isSafeInteger(count) ||
            !Number.isSafeInteger(first) ||
            count <= 0 ||
            first <= 0 ||
            first > data.length)
            continue;
        const header = data.slice(0, first).trim().split(/\s+/u).map(Number);
        for (let index = 0; index < Math.min(count, Math.floor(header.length / 2)); index += 1) {
            const number = header[index * 2];
            const offset = header[index * 2 + 1];
            if (number === undefined || offset === undefined)
                continue;
            const nextOffset = header[index * 2 + 3] ?? data.length - first;
            objects.set(number, {
                number,
                dict: data.slice(first + offset, first + nextOffset),
                stream: null,
            });
        }
    }
}
function decodeStream(object, maxBytes) {
    let data = object.stream;
    if (data === null)
        return null;
    if (maxBytes <= 0 || data.length > MAX_STREAM_BYTES)
        throw new PdfParseLimitError();
    if (/\/ASCIIHexDecode\b/u.test(object.dict)) {
        const text = data.toString("latin1").replace(/\s+/gu, "").replace(/>$/u, "");
        if (!/^[0-9A-Fa-f]*$/u.test(text))
            return null;
        data = Buffer.from(text.length % 2 === 0 ? text : `${text}0`, "hex");
    }
    if (/\/FlateDecode\b/u.test(object.dict)) {
        try {
            data = inflateSync(data, { maxOutputLength: maxBytes });
        }
        catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ERR_BUFFER_TOO_LARGE")
                throw new PdfParseLimitError();
            return null;
        }
    }
    if (data.length > maxBytes)
        throw new PdfParseLimitError();
    return data;
}
export class PdfParseLimitError extends Error {
}
function collectPageTree(source, objects) {
    const catalog = [...objects.values()].find((object) => /\/Type\s*\/Catalog\b/u.test(object.dict));
    const rootRef = catalog === undefined ? null : /\/Pages\s+(\d+)\s+\d+\s+R/u.exec(catalog.dict);
    const pages = [];
    const seen = new Set();
    if (rootRef !== null) {
        walkPageTree(Number(rootRef[1]), objects, null, pages, seen);
    }
    if (pages.length === 0) {
        for (const object of objects.values()) {
            if (!isPageDictionary(object.dict))
                continue;
            pages.push({ number: object.number, dict: object.dict, resources: null });
        }
    }
    if (pages.length > 0)
        return pages;
    // Last resort for files with a damaged page tree: any /Type /Page object.
    const fallback = /\/Type\s*\/Page\b/u;
    for (const object of objects.values()) {
        if (fallback.test(object.dict))
            pages.push({ number: object.number, dict: object.dict, resources: null });
    }
    return pages;
}
function walkPageTree(number, objects, inheritedResources, pages, seen) {
    if (seen.has(number))
        return;
    seen.add(number);
    const object = objects.get(number);
    if (object === undefined)
        return;
    const resources = resolveReference(object.dict, "Resources", objects) ?? inheritedResources;
    if (isPageDictionary(object.dict)) {
        pages.push({ number, dict: object.dict, resources });
        return;
    }
    const kids = /\/Kids\s*\[([^\]]*)\]/u.exec(object.dict);
    if (kids === null)
        return;
    for (const kid of kids[1]?.matchAll(/(\d+)\s+\d+\s+R/gu) ?? []) {
        walkPageTree(Number(kid[1]), objects, resources, pages, seen);
    }
}
function isPageDictionary(dict) {
    return /\/Type\s*\/Page\b/u.test(dict) && !/\/Type\s*\/Pages\b/u.test(dict);
}
function resolveReference(dict, key, objects) {
    const reference = new RegExp(`/${key}\\s+(\\d+)\\s+\\d+\\s+R`, "u").exec(dict);
    if (reference !== null)
        return objects.get(Number(reference[1]))?.dict ?? null;
    const inline = new RegExp(`/${key}\\s*`, "u").exec(dict);
    if (inline === null)
        return null;
    const start = inline.index + inline[0].length;
    return dict.startsWith("<<", start) ? readBalancedDictionary(dict, start) : null;
}
function readBalancedDictionary(text, start) {
    let depth = 0;
    let index = start;
    while (index < text.length) {
        if (text.startsWith("<<", index)) {
            depth += 1;
            index += 2;
            continue;
        }
        if (text.startsWith(">>", index)) {
            depth -= 1;
            index += 2;
            if (depth === 0)
                return text.slice(start, index);
            continue;
        }
        index += 1;
    }
    return null;
}
function extractPageText(page, objects, decode, fontCache) {
    const fonts = readFonts(page, objects, decode, fontCache);
    const streams = readContentStreams(page.dict, objects, decode);
    const parts = [];
    let chars = 0;
    for (const stream of streams) {
        const text = decodeContent(stream, fonts);
        chars += text.length;
        if (chars > MAX_STREAM_BYTES)
            throw new PdfParseLimitError();
        if (text.length > 0)
            parts.push(text);
    }
    return parts
        .join("\n")
        .replace(/[ \t]+\n/gu, "\n")
        .replace(/\n{3,}/gu, "\n\n")
        .trim();
}
function readContentStreams(dict, objects, decode) {
    const references = [];
    const array = /\/Contents\s*\[([^\]]*)\]/u.exec(dict);
    if (array !== null) {
        for (const match of array[1]?.matchAll(/(\d+)\s+\d+\s+R/gu) ?? [])
            references.push(Number(match[1]));
    }
    else {
        const single = /\/Contents\s+(\d+)\s+\d+\s+R/u.exec(dict);
        if (single !== null)
            references.push(Number(single[1]));
    }
    const streams = [];
    for (const reference of references) {
        const object = objects.get(reference);
        if (object === undefined)
            continue;
        const decoded = decode(object);
        if (decoded !== null)
            streams.push(decoded);
    }
    return streams;
}
function readFonts(page, objects, decode, fontCache) {
    const fonts = new Map();
    const resources = page.resources;
    if (resources === null)
        return fonts;
    let fontDict;
    const reference = /\/Font\s+(\d+)\s+\d+\s+R/u.exec(resources);
    if (reference !== null) {
        const target = objects.get(Number(reference[1]))?.dict;
        if (target === undefined)
            return fonts;
        fontDict = target;
    }
    else {
        const inline = /\/Font\s*/u.exec(resources);
        if (inline === null)
            return fonts;
        const start = inline.index + inline[0].length;
        if (!resources.startsWith("<<", start))
            return fonts;
        const extracted = readBalancedDictionary(resources, start);
        if (extracted === null)
            return fonts;
        fontDict = extracted;
    }
    for (const match of fontDict.matchAll(/\/([A-Za-z0-9_.+-]+)\s+(\d+)\s+\d+\s+R/gu)) {
        const name = match[1];
        const object = objects.get(Number(match[2]));
        if (name === undefined || object === undefined)
            continue;
        let font = fontCache.get(object);
        if (font === undefined) {
            font = readFont(object, objects, decode);
            fontCache.set(object, font);
        }
        fonts.set(name, font);
    }
    return fonts;
}
function readFont(object, objects, decode) {
    const bytesPerCode = /\/Subtype\s*\/Type0\b/u.test(object.dict) ? 2 : 1;
    const reference = /\/ToUnicode\s+(\d+)\s+\d+\s+R/u.exec(object.dict);
    const cmap = reference === null ? undefined : objects.get(Number(reference[1]));
    const decoded = cmap === undefined ? null : decode(cmap);
    return {
        bytesPerCode,
        toUnicode: decoded === null ? null : parseToUnicode(decoded.toString("latin1")),
    };
}
function parseToUnicode(text) {
    const map = new Map();
    let remainingEntries = MAX_CMAP_ENTRIES;
    function set(source, target) {
        if (--remainingEntries < 0)
            throw new PdfParseLimitError();
        map.set(source, target);
    }
    for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/gu)) {
        for (const pair of (block[1] ?? "").matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>/gu)) {
            const source = normalizeHex(pair[1] ?? "");
            const target = hexToUnicode(pair[2] ?? "");
            if (source.length > 0)
                set(source, target);
        }
    }
    for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/gu)) {
        const body = block[1] ?? "";
        const rangePattern = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]*)>|\[([\s\S]*?)\])/gu;
        for (const range of body.matchAll(rangePattern)) {
            const start = Number.parseInt(range[1] ?? "0", 16);
            const end = Number.parseInt(range[2] ?? "0", 16);
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start)
                continue;
            const width = (range[1] ?? "").length;
            if (range[3] !== undefined) {
                if (end - start >= remainingEntries)
                    throw new PdfParseLimitError();
                const base = hexToCodePoints(range[3]);
                for (let code = start; code <= end; code += 1) {
                    const offset = code - start;
                    const mapped = base.map((point) => point + offset);
                    set(code.toString(16).toUpperCase().padStart(width, "0"), fromCodePoints(mapped));
                }
            }
            else {
                for (const [index, item] of [
                    ...(range[4] ?? "").matchAll(/<([0-9A-Fa-f]*)>/gu),
                ].entries()) {
                    const code = start + index;
                    if (code > end)
                        break;
                    set(code.toString(16).toUpperCase().padStart(width, "0"), hexToUnicode(item[1] ?? ""));
                }
            }
        }
    }
    return map;
}
function normalizeHex(value) {
    return value.toUpperCase();
}
function hexToCodePoints(value) {
    const points = [];
    for (let index = 0; index + 3 < value.length; index += 4)
        points.push(Number.parseInt(value.slice(index, index + 4), 16));
    return points;
}
function hexToUnicode(value) {
    const points = hexToCodePoints(value);
    return fromCodePoints(points);
}
function fromCodePoints(points) {
    // UTF-16BE code units; join without String.fromCodePoint so surrogate pairs
    // present in the CMap survive as two units.
    return points.map((point) => String.fromCharCode(point)).join("");
}
function decodeContent(data, fonts) {
    const text = data.toString("latin1");
    const output = [];
    let font;
    let index = 0;
    let newlinePending = false;
    let pendingString = "";
    let lastMatrixY = null;
    let lastName = null;
    let operands = [];
    let spacePending = false;
    function write(value) {
        if (value.length === 0)
            return;
        if (newlinePending && output.length > 0 && !output[output.length - 1]?.endsWith("\n"))
            output.push("\n");
        else if (spacePending && output.length > 0)
            output.push(" ");
        newlinePending = false;
        spacePending = false;
        output.push(value);
    }
    function resetOperands() {
        operands = [];
        lastName = null;
    }
    while (index < text.length) {
        const char = text[index];
        if (char === "%") {
            const end = text.indexOf("\n", index);
            index = end < 0 ? text.length : end + 1;
            continue;
        }
        if (/\s/u.test(char ?? "")) {
            index += 1;
            continue;
        }
        if (char === "(") {
            const parsed = readLiteralString(text, index);
            pendingString = decodeBytes(parsed.bytes, font);
            index = parsed.next;
            continue;
        }
        if (char === "<" && text[index + 1] !== "<") {
            const end = text.indexOf(">", index + 1);
            if (end < 0)
                break;
            pendingString = decodeBytes(hexBytes(text.slice(index + 1, end)), font);
            index = end + 1;
            continue;
        }
        if (char === "<" && text[index + 1] === "<") {
            const end = text.indexOf(">>", index + 2);
            index = end < 0 ? text.length : end + 2;
            continue;
        }
        if (char === "[") {
            const parsed = readArray(text, index, fonts, font);
            pendingString = parsed.text;
            index = parsed.next;
            continue;
        }
        if (char === "/") {
            const match = /^\/[A-Za-z0-9_.+-]*/u.exec(text.slice(index));
            lastName = match?.[0].slice(1) ?? null;
            index += match?.[0].length ?? 1;
            continue;
        }
        if (char === "'" || (char === '"' && !/[A-Za-z0-9_.+-]/u.test(text[index + 1] ?? ""))) {
            newlinePending = true;
            write(pendingString);
            pendingString = "";
            resetOperands();
            index += 1;
            continue;
        }
        if (/[-+.\d]/u.test(char ?? "")) {
            const number = /^[-+]?(?:\d+\.?\d*|\.\d+)/u.exec(text.slice(index));
            if (number !== null) {
                operands.push(Number(number[0]));
                if (operands.length > 6)
                    operands.shift();
                index += number[0].length;
                continue;
            }
        }
        const word = /^[A-Za-z*'"]+/u.exec(text.slice(index));
        if (word !== null) {
            const operator = word[0] ?? "";
            if (operator === "BI") {
                index = skipInlineImage(text, index + operator.length);
                resetOperands();
                continue;
            }
            if (operator === "BT") {
                if (output.length > 0)
                    newlinePending = true;
            }
            else if (operator === "ET" || operator === "T*") {
                newlinePending = true;
            }
            else if (operator === "Tj" || operator === "TJ") {
                write(pendingString);
                pendingString = "";
            }
            else if (operator === "Tf") {
                if (lastName !== null)
                    font = fonts.get(lastName);
            }
            else if (operator === "Td" || operator === "TD") {
                const ty = operands[operands.length - 1] ?? 0;
                const tx = operands[operands.length - 2] ?? 0;
                if (Math.abs(ty) > 0.01)
                    newlinePending = true;
                else if (tx > 0.5)
                    spacePending = true;
            }
            else if (operator === "Tm") {
                const y = operands[operands.length - 1];
                if (y !== undefined) {
                    if (lastMatrixY !== null && Math.abs(y - lastMatrixY) > 1)
                        newlinePending = true;
                    lastMatrixY = y;
                }
            }
            resetOperands();
            index += operator.length;
            continue;
        }
        index += 1;
    }
    return output
        .join("")
        .replace(/[ \t]+/gu, " ")
        .replace(/ *\n */gu, "\n")
        .trim();
}
function skipInlineImage(text, start) {
    const id = /\bID[\r\n ]/u.exec(text.slice(start));
    if (id === null)
        return text.length;
    const dataStart = start + id.index + id[0].length;
    const end = /\sEI(?=[\s]|$)/u.exec(text.slice(dataStart));
    return end === null ? text.length : dataStart + end.index + end[0].length;
}
function readLiteralString(text, start) {
    const bytes = [];
    let depth = 1;
    let index = start + 1;
    while (index < text.length) {
        const char = text[index];
        if (char === "\\") {
            const next = text[index + 1];
            index += 2;
            if (next === undefined)
                break;
            if (next === "n")
                bytes.push(0x0a);
            else if (next === "r")
                bytes.push(0x0d);
            else if (next === "t")
                bytes.push(0x09);
            else if (next === "b")
                bytes.push(0x08);
            else if (next === "f")
                bytes.push(0x0c);
            else if (next === "\r") {
                if (text[index] === "\n")
                    index += 1;
            }
            else if (next === "\n") {
                // Line continuation contributes nothing.
            }
            else if (/[0-7]/u.test(next)) {
                let octal = next;
                while (octal.length < 3 && /[0-7]/u.test(text[index] ?? "")) {
                    octal += text[index];
                    index += 1;
                }
                bytes.push(Number.parseInt(octal, 8) & 0xff);
            }
            else {
                bytes.push(next.charCodeAt(0) & 0xff);
            }
            continue;
        }
        if (char === "(") {
            depth += 1;
            bytes.push(0x28);
        }
        else if (char === ")") {
            depth -= 1;
            if (depth === 0)
                return { bytes: Buffer.from(bytes), next: index + 1 };
            bytes.push(0x29);
        }
        else if (char !== undefined) {
            bytes.push(char.charCodeAt(0) & 0xff);
        }
        index += 1;
    }
    return { bytes: Buffer.from(bytes), next: index };
}
function hexBytes(value) {
    const clean = value.replace(/[^0-9A-Fa-f]/gu, "");
    return Buffer.from(clean.length % 2 === 0 ? clean : `${clean}0`, "hex");
}
function readArray(text, start, fonts, initialFont) {
    const parsed = readArrayTokens(text, start);
    const font = initialFont ?? fonts.values().next().value;
    const output = [];
    for (const token of parsed.tokens) {
        if (token.kind === "string")
            output.push(decodeBytes(token.bytes, font));
        else if (token.kind === "number" && token.value <= -120)
            output.push(" ");
    }
    return { text: output.join(""), next: parsed.next };
}
function readArrayTokens(text, start) {
    const tokens = [];
    let index = start + 1;
    while (index < text.length) {
        const char = text[index];
        if (char === "]")
            return { tokens, next: index + 1 };
        if (char === "(") {
            const parsed = readLiteralString(text, index);
            tokens.push({ kind: "string", bytes: parsed.bytes });
            index = parsed.next;
            continue;
        }
        if (char === "<" && text[index + 1] !== "<") {
            const end = text.indexOf(">", index + 1);
            if (end < 0)
                break;
            tokens.push({ kind: "string", bytes: hexBytes(text.slice(index + 1, end)) });
            index = end + 1;
            continue;
        }
        const number = /^-?\d+(?:\.\d+)?/u.exec(text.slice(index));
        if (number !== null) {
            tokens.push({ kind: "number", value: Number(number[0]) });
            index += number[0].length;
            continue;
        }
        index += 1;
    }
    return { tokens, next: index };
}
function decodeBytes(bytes, font) {
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
        const swapped = Buffer.alloc(bytes.length - 2);
        for (let index = 2; index + 1 < bytes.length; index += 2) {
            swapped[index - 2] = bytes[index + 1] ?? 0;
            swapped[index - 1] = bytes[index] ?? 0;
        }
        return swapped.toString("utf16le");
    }
    if (font?.toUnicode === undefined || font.toUnicode === null)
        return bytes.toString("latin1");
    const width = font.bytesPerCode;
    const output = [];
    for (let index = 0; index + width <= bytes.length; index += width) {
        const code = bytes
            .subarray(index, index + width)
            .toString("hex")
            .toUpperCase();
        const mapped = font.toUnicode.get(code.padStart(width * 2, "0")) ??
            font.toUnicode.get(code.replace(/^0+/u, "")) ??
            font.toUnicode.get(code);
        output.push(mapped ?? bytes.subarray(index, index + width).toString("latin1"));
    }
    const consumed = Math.floor(bytes.length / width) * width;
    if (consumed < bytes.length)
        output.push(bytes.subarray(consumed).toString("latin1"));
    return output.join("");
}
