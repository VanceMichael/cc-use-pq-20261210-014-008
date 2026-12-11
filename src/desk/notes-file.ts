import { createHash } from 'node:crypto';

/**
 * 复检文件读取。
 *
 * 复检文件通常是一段复检单 JSON 数组，也可能包成 `{station, notes:[...]}`。
 * 文件可能在末尾被截断：已经完整写出的复检单仍然可以采用，损坏的尾部
 * 作为字节范围报告出来，而不是让整份材料作废。
 */

export interface NotesDamage {
  /** 损坏开始的字节位置。 */
  offset: number;
  /** 送达的字节总数。 */
  received: number;
  /** 损坏占用的字节数，即 received - offset。 */
  lost: number;
  reason: string;
}

export interface NotesDocument {
  notes: unknown[];
  damage: NotesDamage | null;
  /** 包装文件里自带的来源标记。 */
  station?: string;
}

const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;
const COMMA = 0x2c;
const QUOTE = 0x22;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const BACKSLASH = 0x5c;
const MAX_DEPTH = 64;
const MAX_NOTES = 1_000;

function space(byte: number) {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function skipSpace(raw: Buffer, at: number) {
  let offset = at;
  while (offset < raw.length && space(raw[offset]!)) {
    offset++;
  }
  return offset;
}

interface Scan {
  end: number;
  complete: boolean;
}

function scanString(raw: Buffer, start: number): Scan {
  for (let at = start + 1; at < raw.length; at++) {
    const byte = raw[at]!;
    if (byte === BACKSLASH) {
      at++;
      continue;
    }
    if (byte === QUOTE) {
      return {end: at + 1, complete: true};
    }
  }
  return {end: raw.length, complete: false};
}

function scanComposite(raw: Buffer, start: number): Scan {
  let depth = 0;
  let quoted = false;
  for (let at = start; at < raw.length; at++) {
    const byte = raw[at]!;
    if (quoted) {
      if (byte === BACKSLASH) {
        at++;
      } else if (byte === QUOTE) {
        quoted = false;
      }
      continue;
    }
    if (byte === QUOTE) {
      quoted = true;
    } else if (byte === OPEN_OBJECT || byte === OPEN_ARRAY) {
      depth++;
      if (depth > MAX_DEPTH) {
        return {end: at, complete: false};
      }
    } else if (byte === CLOSE_OBJECT || byte === CLOSE_ARRAY) {
      depth--;
      if (depth === 0) {
        return {end: at + 1, complete: true};
      }
      if (depth < 0) {
        return {end: at, complete: false};
      }
    }
  }
  return {end: raw.length, complete: false};
}

function scanLiteral(raw: Buffer, start: number, text: string): Scan {
  if (start + text.length > raw.length) {
    return {end: raw.length, complete: false};
  }
  for (let at = 0; at < text.length; at++) {
    if (raw[start + at] !== text.charCodeAt(at)) {
      return {end: start, complete: false};
    }
  }
  return {end: start + text.length, complete: true};
}

function scanNumber(raw: Buffer, start: number): Scan {
  let at = start;
  if (raw[at] === 0x2d) {
    at++;
  }
  let digits = 0;
  while (at < raw.length) {
    const byte = raw[at]!;
    const numeric = (byte >= 0x30 && byte <= 0x39) || byte === 0x2e || byte === 0x65
      || byte === 0x45 || byte === 0x2b || byte === 0x2d;
    if (!numeric) {
      break;
    }
    digits++;
    at++;
  }
  return {end: at, complete: digits > 0};
}

function scanValue(raw: Buffer, start: number): Scan {
  const at = skipSpace(raw, start);
  if (at >= raw.length) {
    return {end: raw.length, complete: false};
  }
  const byte = raw[at]!;
  if (byte === OPEN_OBJECT || byte === OPEN_ARRAY) {
    return scanComposite(raw, at);
  }
  if (byte === QUOTE) {
    return scanString(raw, at);
  }
  if (byte === 0x74) {
    return scanLiteral(raw, at, 'true');
  }
  if (byte === 0x66) {
    return scanLiteral(raw, at, 'false');
  }
  if (byte === 0x6e) {
    return scanLiteral(raw, at, 'null');
  }
  return scanNumber(raw, at);
}

function decode(raw: Buffer) {
  return new TextDecoder('utf-8',{fatal:true}).decode(raw);
}

function readArray(raw: Buffer): NotesDocument {
  const received = raw.length;
  const at = skipSpace(raw,0);
  if (at >= received) {
    return {notes:[],damage:{offset:0,received,lost:received,reason:'复检文件为空'}};
  }
  if (raw[at] !== OPEN_ARRAY) {
    return {notes:[],damage:{offset:0,received,lost:received,reason:'复检文件不是复检单数组'}};
  }
  const inside=readArrayBody(raw,at);
  if (!inside.damage && inside.notes.length>MAX_NOTES) {
    return {notes:[],damage:{offset:0,received,lost:received,reason:'复检单数量超过范围'}};
  }
  return inside;
}

/** 从数组的 `[` 开始读取；返回完整写出的复检单和尾部损坏范围。 */
function readArrayBody(raw: Buffer, open: number): NotesDocument {
  const received = raw.length;
  let at = skipSpace(raw, open);
  if (at >= received || raw[at] !== OPEN_ARRAY) {
    return {notes:[],damage:{offset:at,received,lost:received-at,reason:'复检文件不是复检单数组'}};
  }
  at++;
  const notes: unknown[] = [];
  for (;;) {
    at = skipSpace(raw,at);
    if (at >= received) {
      return {notes,damage:{offset:at,received,lost:received-at,reason:'复检单数组在结束符前截断'}};
    }
    if (raw[at] === CLOSE_ARRAY) {
      at++;
      break;
    }
    const start = at;
    const value = scanValue(raw,start);
    if (!value.complete) {
      return {notes,damage:{offset:start,received,lost:received-start,reason:'复检单在末尾截断'}};
    }
    try {
      notes.push(JSON.parse(decode(raw.subarray(start,value.end))));
    } catch {
      return {notes,damage:{offset:start,received,lost:received-start,reason:'复检单内容无法解析'}};
    }
    at = skipSpace(raw,value.end);
    if (at >= received) {
      return {notes,damage:{offset:at,received,lost:received-at,reason:'复检单数组缺少结束符'}};
    }
    if (raw[at] === COMMA) {
      at++;
      continue;
    }
    if (raw[at] === CLOSE_ARRAY) {
      at++;
      break;
    }
    return {notes,damage:{offset:at,received,lost:received-at,reason:'复检单数组的分隔符损坏'}};
  }
  at = skipSpace(raw,at);
  if (at < received) {
    return {notes,damage:{offset:at,received,lost:received-at,reason:'复检数组之后有多余字节'}};
  }
  if (notes.length > MAX_NOTES) {
    return {notes:[],damage:{offset:0,received,lost:received,reason:'复检单数量超过范围'}};
  }
  return {notes,damage:null};
}

function tooMany(raw: Buffer): NotesDocument {
  return {notes:[],damage:{offset:0,received:raw.length,lost:raw.length,reason:'复检单数量超过范围'}};
}

/**
 * 读取复检文件字节。完整 JSON 直接采用；末尾截断时采用已经完整写出的
 * 复检单，并报告损坏范围。
 */
export function readNotesDocument(raw: Buffer): NotesDocument {
  try {
    const value: unknown = JSON.parse(decode(raw));
    if (Array.isArray(value)) {
      return value.length>MAX_NOTES?tooMany(raw):{notes:value,damage:null};
    }
    if (value && typeof value==='object') {
      const wrapper=value as {notes?:unknown;station?:unknown};
      if (Array.isArray(wrapper.notes)) {
        if (wrapper.notes.length>MAX_NOTES) {
          return tooMany(raw);
        }
        const document:NotesDocument={notes:wrapper.notes,damage:null};
        if (typeof wrapper.station==='string') {
          document.station=wrapper.station;
        }
        return document;
      }
    }
    return {notes:[],damage:{offset:0,received:raw.length,lost:raw.length,reason:'复检文件不是复检单数组'}};
  } catch {
    return readTruncated(raw);
  }
}

/** 截断的包装文件：保留来源标记，并尽力取出已经完整写出的复检单。 */
function readTruncated(raw: Buffer): NotesDocument {
  const opening = skipSpace(raw,0);
  if (opening < raw.length && raw[opening] === OPEN_OBJECT) {
    // 包装文件的键顺序不定：在顶部一层查找 "notes": [ ...。
    for (let at = opening + 1; at < raw.length; at++) {
      if (raw[at] !== QUOTE) {
        continue;
      }
      const key = scanString(raw,at);
      if (!key.complete) {
        break;
      }
      if (raw.subarray(at,key.end).toString('latin1') !== '"notes"') {
        at = key.end - 1;
        continue;
      }
      const colon = skipSpace(raw,key.end);
      if (raw[colon] !== 0x3a) {
        break;
      }
      const start = skipSpace(raw,colon + 1);
      if (raw[start] !== OPEN_ARRAY) {
        break;
      }
      const inside=readArrayBody(raw,start);
      const document:NotesDocument={notes:inside.notes,damage:inside.damage};
      const station=readStation(raw);
      if (station) {
        document.station=station;
      }
      return document;
    }
  }
  return readArray(raw);
}

function readStation(raw: Buffer) {
  const head=raw.subarray(0,Math.min(raw.length,1024)).toString('latin1');
  const match = /"station"\s*:\s*"([a-z][a-z0-9-]{0,31})"/.exec(head);
  return match ? match[1]! : undefined;
}

export function notesDigest(raw: Buffer) {
  return createHash('sha256').update(raw).digest('hex');
}
