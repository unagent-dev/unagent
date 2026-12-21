import { describe, expect, it } from 'vitest';
import {
  quoteTomlString,
  removeTable,
  removeTableKey,
  setRootKey,
  setSelectedModelInline,
  setTableKey,
} from '../src/toml-edit.js';

describe('quoteTomlString', () => {
  it('escapes backslashes and quotes', () => {
    expect(quoteTomlString('a\\b')).toBe('"a\\\\b"');
    expect(quoteTomlString('a"b')).toBe('"a\\"b"');
  });
});

describe('setTableKey', () => {
  it('updates a key in an existing table preserving comments', () => {
    const text = '[models.setup]\n# note\nbase_url = "old"\nmodel = "m"\n';
    const next = setTableKey(text, ['models', 'setup'], 'base_url', 'https://x');
    expect(next).toContain('# note');
    expect(next).toContain('base_url = https://x');
    expect(next).toContain('model = "m"');
  });
  it('creates a missing table at the end', () => {
    const next = setTableKey('[approval]\nmode = "ask"\n', ['models', 'setup'], 'model', '"m"');
    expect(next).toContain('[approval]');
    expect(next).toContain('[models.setup]\nmodel = "m"');
  });
});

describe('removeTable / removeTableKey', () => {
  it('removes a table block but leaves the next table', () => {
    const text = '[model]\na = 1\n[models.setup]\nb = 2\n[approval]\nmode = "x"\n';
    const next = removeTable(text, ['model']);
    expect(next).not.toContain('[model]');
    expect(next).toContain('[models.setup]');
    expect(next).toContain('[approval]');
  });
  it('removes one key', () => {
    const next = removeTableKey('[p.setup]\na = 1\nb = 2\n', ['p', 'setup'], 'a');
    expect(next).not.toContain('a = 1');
    expect(next).toContain('b = 2');
  });
});

describe('root keys and selected_model inline', () => {
  it('inserts a root key before the first table', () => {
    const next = setRootKey('# banner\n[approval]\nmode = "ask"\n', 'selected_model', '"setup"');
    expect(next.indexOf('selected_model')).toBeLessThan(next.indexOf('[approval]'));
  });
  it('converts a selected_model table to an inline scalar', () => {
    const text = '[selected_model]\nprovider = "p"\nmodel = "m"\n\n[approval]\nmode = "ask"\n';
    const next = setSelectedModelInline(text, 'setup');
    expect(next).toContain('selected_model = "setup"');
    expect(next).not.toContain('[selected_model]');
    expect(next).toContain('[approval]');
  });
});