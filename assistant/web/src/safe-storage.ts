/** Storage that may refuse: a refusal loses only what was remembered; the page works without it. */
export function stored(storage: () => Storage, key: string): string | null {
  try {
    return storage().getItem(key);
  } catch {
    return null;
  }
}

/** Remembers `value`, or forgets the key when it is null. */
export function store(
  storage: () => Storage,
  key: string,
  value: string | null,
) {
  try {
    if (value === null) storage().removeItem(key);
    else storage().setItem(key, value);
  } catch {
    // See `stored`.
  }
}
