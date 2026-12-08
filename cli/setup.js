import {
  CliError,
  authenticationFor,
  configureAuthentication,
  serverOrigin,
  verifyConnection,
  withTerminalPrompt,
} from "./connection.js";

const methods = {
  cloudflare: "Cloudflare Access",
  bearer: "Bearer token",
  basic: "Basic authentication",
  custom: "Custom request headers",
};

async function chooseMethod(recommended) {
  const prompt = recommended
    ? `Authentication (cloudflare, bearer, basic, custom) [${recommended}]: `
    : "Authentication (cloudflare, bearer, basic, custom): ";
  return withTerminalPrompt(async (ask) => {
    for (;;) {
      const type = (await ask(prompt)).trim().toLowerCase() || recommended;
      if (Object.hasOwn(methods, type)) return type;
      process.stderr.write(
        "Enter one of the listed methods, or press Ctrl+C to cancel.\n",
      );
    }
  });
}

export async function guidedConnection(override, current, savedAuth) {
  const address = override ?? (!process.stdin.isTTY ? current : undefined);
  const origin = serverOrigin(
    address ??
      (await withTerminalPrompt(async (ask) => {
        const fallback = serverOrigin(current ?? "http://127.0.0.1:5173");
        return (
          (await ask(`Workspace address [${fallback}]: `)).trim() || fallback
        );
      })),
  );
  let auth = authenticationFor(origin, savedAuth);
  let replacement;
  process.stderr.write(`Checking ${origin}…\n`);
  for (;;) {
    try {
      await verifyConnection(origin, auth);
      return { origin, auth, replacement };
    } catch (error) {
      const { status, hint } = error.details ?? {};
      if (status !== 401 && status !== 403 && !hint) throw error;
      if (auth?.source === "environment")
        throw new CliError(
          error.code,
          "The workspace rejected the injected authentication. Check the environment credentials and gateway policy.",
          error.exit,
          error.details,
        );
      if (!origin.startsWith("https://"))
        throw new CliError(
          error.code,
          "Access denied on HTTP. Use the workspace's HTTPS address for credentials, or check its network access policy.",
          error.exit,
          error.details,
        );
      if (replacement) {
        const again = await withTerminalPrompt((ask) =>
          ask("Authentication was not accepted. Try again? [y/N]: "),
        );
        if (again.trim().toLowerCase() !== "y") throw error;
      } else if (hint) {
        process.stderr.write(`The gateway requests ${methods[hint]}.\n`);
      } else {
        process.stderr.write(
          "Access was denied. Choose the authentication method provided by your gateway.\n",
        );
      }
      const type = await chooseMethod(hint ?? auth?.type);
      auth = await configureAuthentication(type, origin);
      replacement = auth;
    }
  }
}
