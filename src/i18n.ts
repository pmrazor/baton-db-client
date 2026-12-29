const korean = baton.language.toLowerCase().startsWith("ko");

/** The text in the language that Baton shows: Korean, or English for all others. */
export const t = (en: string, ko: string): string => (korean ? ko : en);
