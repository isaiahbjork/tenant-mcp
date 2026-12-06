// The one function probe.ts needs from preflight's src/api/openapi.ts, copied as it is there.
export function singular(name: string): string {
  if (name.endsWith("ies")) return name.slice(0, -3) + "y";
  if (/(ss|sh|ch|x)es$/.test(name)) return name.slice(0, -2);
  if (name.endsWith("s")) return name.slice(0, -1);
  return name;
}
