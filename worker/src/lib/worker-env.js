// Keep binding lookups lazy and run getters with the original receiver.
// Target the local overrides so even a frozen env can supply a wrapped DB.
export function withBindings(env, overrides) {
  return new Proxy(overrides, {
    get: (local, key) => Object.hasOwn(local, key) ? local[key] : env[key],
    has: (local, key) => Object.hasOwn(local, key) || key in env,
    getPrototypeOf: () => Object.getPrototypeOf(env),
    ownKeys: local => Array.from(new Set(Reflect.ownKeys(env).concat(Reflect.ownKeys(local)))),
    getOwnPropertyDescriptor(local, key) {
      if (Object.hasOwn(local, key)) return Object.getOwnPropertyDescriptor(local, key);
      const descriptor = Object.getOwnPropertyDescriptor(env, key);
      if (descriptor) descriptor.configurable = true;
      return descriptor;
    },
  });
}
