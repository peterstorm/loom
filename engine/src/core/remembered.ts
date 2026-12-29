/** `derive`, asked once per key. The answers are kept as long as the function is: mutable only as a cache. */
export function remembered<T>(derive: (key: string) => T): (key: string) => T {
  const known = new Map<string, Readonly<{ value: T }>>();
  return (key) => {
    const seen = known.get(key) ?? { value: derive(key) };
    known.set(key, seen);
    return seen.value;
  };
}
