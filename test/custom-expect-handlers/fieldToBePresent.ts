import { expect } from '@jest/globals';
import type { MatcherFunction } from 'expect';

const fieldToBePresent: MatcherFunction<[field: PropertyKey, location: unknown]> =
  function (actual, field: PropertyKey, location) {

      const isObject = typeof actual === 'object' && actual !== null;

      const hasField =
      isObject &&
      Object.prototype.hasOwnProperty.call(actual, field);

      const pass =
      hasField &&
      (actual as Record<PropertyKey, unknown>)[field] !== undefined;

      if (pass) {
          return {
              message: () =>
                  `The ${field.toString()} at ${location} exists and is defined.`,
              pass: true,
          };
      } else {
          console.log(field.toString());
          return {
              message: () =>
                  `The ${field.toString()} at ${location} either does not exist or is undefined.`,
              pass: false,
          };
      }
  };

expect.extend({
    fieldToBePresent,
});

declare module 'expect' {
    interface AsymmetricMatchers {
        fieldToBePresent(field: PropertyKey, location: string): void;
    }
    interface Matchers<R> {
        fieldToBePresent(field: PropertyKey, location: string): R;
    }
}
