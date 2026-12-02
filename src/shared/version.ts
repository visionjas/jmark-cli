declare const __AMARK_VERSION__: string | undefined;

export const AMARK_VERSION: string =
  typeof __AMARK_VERSION__ === 'string' && __AMARK_VERSION__.length > 0
    ? __AMARK_VERSION__
    : '0.5.1';
