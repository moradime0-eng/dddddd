import { parseMellatReturn } from './mellat.driver';

describe('parseMellatReturn', () => {
  it('parses a plain error code without comma: "421"', () => {
    const result = parseMellatReturn('421');
    expect(result.statusCode).toBe('421');
    expect(result.refId).toBeNull();
  });

  it('parses a plain error code without comma: "24"', () => {
    const result = parseMellatReturn('24');
    expect(result.statusCode).toBe('24');
    expect(result.refId).toBeNull();
  });

  it('parses a success response with comma: "0,123456789"', () => {
    const result = parseMellatReturn('0,123456789');
    expect(result.statusCode).toBe('0');
    expect(result.refId).toBe('123456789');
  });

  it('parses a plain error code without comma: "17"', () => {
    const result = parseMellatReturn('17');
    expect(result.statusCode).toBe('17');
    expect(result.refId).toBeNull();
  });

  it('parses a response with extra comma-separated fields: "0,123456789,extra"', () => {
    const result = parseMellatReturn('0,123456789,extra');
    expect(result.statusCode).toBe('0');
    expect(result.refId).toBe('123456789,extra');
  });

  it('trims whitespace from the raw value', () => {
    const result = parseMellatReturn('  0,999999  ');
    expect(result.statusCode).toBe('0');
    expect(result.refId).toBe('999999');
  });

  it('handles empty string', () => {
    const result = parseMellatReturn('');
    expect(result.statusCode).toBe('');
    expect(result.refId).toBeNull();
  });
});