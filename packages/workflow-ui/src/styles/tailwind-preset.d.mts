// The preset's type, written out with no import, so the console's type-check reads it with the console's own install.
// Each field is what Tailwind's Config takes for it.
type Theme = Record<string, any>;
declare const preset: { darkMode: ["class"]; theme: Theme & { extend: Theme }; plugins: ((api: any) => void)[] };
export default preset;
