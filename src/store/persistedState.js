const unsafePathParts = new Set(['__proto__', 'constructor', 'prototype']);

const pathParts = (path) => path.split('.');

const isPlainObject = (value) => (
  value !== null
  && typeof value === 'object'
  && !Array.isArray(value)
);

const mergeStoredValue = (current, stored) => {
  if ((isPlainObject(current) && !isPlainObject(stored))
    || (Array.isArray(current) && !Array.isArray(stored))) return current;
  if (!isPlainObject(stored)) {
    return stored;
  }

  const merged = isPlainObject(current) ? { ...current } : {};
  Object.keys(stored).forEach((key) => {
    if (!unsafePathParts.has(key)) {
      merged[key] = mergeStoredValue(merged[key], stored[key]);
    }
  });
  return merged;
};

const readPath = (source, path) => {
  let value = source;

  for (const part of pathParts(path)) {
    if (
      unsafePathParts.has(part)
      || value === null
      || typeof value !== 'object'
      || !Object.prototype.hasOwnProperty.call(value, part)
    ) {
      return { found: false };
    }
    value = value[part];
  }

  return { found: true, value };
};

const writePath = (target, path, value) => {
  const parts = pathParts(path);
  let cursor = target;

  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (unsafePathParts.has(part)) {
      return;
    }

    if (index === parts.length - 1) {
      cursor[part] = value;
      break;
    }

    const current = cursor[part];
    cursor[part] = Array.isArray(current) ? [...current] : { ...current };
    cursor = cursor[part];
  }
};

const readStoredState = (storage, key) => {
  try {
    const storedValue = storage.getItem(key);
    return typeof storedValue === 'string' ? JSON.parse(storedValue) : storedValue;
  } catch {
    return undefined;
  }
};

const getDefaultStorage = () => {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
};

const createPersistedState = ({
  key = 'vuex',
  paths = [],
  accountPath,
  storage,
} = {}) => (store) => {
  const resolvedStorage = storage ?? getDefaultStorage();
  if (!resolvedStorage) return;

  const storedState = readStoredState(resolvedStorage, key);

  if (storedState && typeof storedState === 'object') {
    const restoredState = { ...store.state };
    paths.forEach((path) => {
      const stored = readPath(storedState, path);
      if (stored.found) {
        const current = readPath(restoredState, path);
        writePath(
          restoredState,
          path,
          mergeStoredValue(current.found ? current.value : undefined, stored.value),
        );
      }
    });
    store.replaceState(restoredState);
  }

  const accountOf = (snapshot) => readPath(snapshot, accountPath).value ?? null;
  let savedAccount = accountPath ? accountOf(storedState) : null;
  let previousSnapshot;
  store.subscribe((_mutation, state) => {
    const stateToPersist = {};
    paths.forEach((path) => {
      const selected = readPath(state, path);
      if (selected.found) {
        writePath(stateToPersist, path, selected.value);
      }
    });
    try {
      const serialized = JSON.stringify(stateToPersist);
      if (serialized === previousSnapshot) return;
      // Another tab may have signed out or switched accounts since this one loaded.
      // Background mutations must never write that former account back into storage.
      if (accountPath && accountOf(readStoredState(resolvedStorage, key)) !== savedAccount) return;
      resolvedStorage.setItem(key, serialized);
      previousSnapshot = serialized;
      if (accountPath) savedAccount = accountOf(stateToPersist);
    } catch {
      // Persistence is best-effort: storage may be unavailable or over quota.
    }
  });
};

export default createPersistedState;
