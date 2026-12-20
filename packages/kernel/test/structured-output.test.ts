import { describe, expect, it } from 'vitest';
import { extractJsonValue } from '../src/session/structured-output.ts';

const fence = String.fromCharCode(96).repeat(3);

describe('extractJsonValue', () => {
  it('parses raw JSON', () => {
    expect(extractJsonValue('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
  });
  it('extracts JSON from prose and a balanced substring', () => {
    const result = extractJsonValue('Here you go: {"a": {"b": 2}} thanks');
    expect(result).toEqual({ ok: true, value: { a: { b: 2 } } });
  });
  it('extracts fenced json blocks', () => {
    const text = 'prefix ' + fence + 'json' + String.fromCharCode(10) + '[1,2]' + String.fromCharCode(10) + fence + ' suffix';
    expect(extractJsonValue(text)).toEqual({ ok: true, value: [1, 2] });
  });
  it('respects braces inside strings', () => {
    const result = extractJsonValue('{"s":"}","n":3}');
    expect(result).toEqual({ ok: true, value: { s: '}', n: 3 } });
  });
  it('rejects empty or non-JSON output', () => {
    expect(extractJsonValue('   ').ok).toBe(false);
    expect(extractJsonValue('no json here').ok).toBe(false);
  });
});
