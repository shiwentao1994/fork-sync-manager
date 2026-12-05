export async function resolve(specifier, context, nextResolve) {
  if (specifier === "cloudflare:workers") {
    return {
      url: new URL("./cloudflare-workers-test-shim.js", import.meta.url).href,
      shortCircuit: true,
    };
  }

  return nextResolve(specifier, context);
}
