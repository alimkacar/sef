import { describe, expect, it } from 'vitest';
import { LineSplitter, parseJsonObject } from './ndjson.js';

describe('LineSplitter', () => {
  it('parça sınırı ve bölünmüş çok baytlı karakteri birleştirir', () => {
    const bytes = Buffer.from('{"a":"ş€😀"}\r\n{"b":1}\nson');
    const splitter = new LineSplitter();
    const lines: string[] = [];
    for (let i = 0; i < bytes.length; i++) lines.push(...splitter.push(bytes.subarray(i, i + 1)));
    lines.push(...splitter.end());
    expect(lines).toEqual(['{"a":"ş€😀"}', '{"b":1}', 'son']);
  });

  it('bozuk veya nesne olmayan satırda undefined döner', () => {
    for (const bad of ['düz metin', '{"x":', 'null', '[1]', '3']) expect(parseJsonObject(bad)).toBeUndefined();
    expect(parseJsonObject('{"x":1}')).toEqual({ x: 1 });
  });
});
