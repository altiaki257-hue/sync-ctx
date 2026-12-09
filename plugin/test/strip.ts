/** Comments may mention directives; only code (regexes, string literals) is checked for directive syntax. */
export const stripComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
