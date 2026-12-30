import { describe, expect, test } from 'vitest';
import { pricingFor } from './model-pricing.js';

describe('pricingFor', () => {
  test('a dated model id gets the price of its own version', () => {
    expect(pricingFor('claude-opus-5-6-20261201')).toMatchObject({ input: 4, output: 20, cacheRead: 0.2, cacheCreate: 5 });
    expect(pricingFor('claude-opus-4-7')).toMatchObject({ input: 5, output: 25 });
    expect(pricingFor('claude-opus-4-1-20250805')).toMatchObject({ input: 15, output: 75 });
    expect(pricingFor('claude-sonnet-4-6')).toMatchObject({ input: 3, output: 15 });
  });
  test('a model with no known price has none', () => {
    expect(pricingFor('glm-5.1')).toBeNull();
  });
});
