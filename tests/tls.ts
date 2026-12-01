import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function certificate(directory: string) {
  const certFile = join(directory, "test.crt");
  const keyFile = join(directory, "test.key");
  const config = join(directory, "openssl.cnf");
  await writeFile(
    config,
    "[req]\ndistinguished_name=dn\n[dn]\n[v3]\nsubjectAltName=IP:127.0.0.1\n",
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-config",
      config,
      "-extensions",
      "v3",
      "-keyout",
      keyFile,
      "-out",
      certFile,
    ],
    { stdio: "ignore" },
  );
  const ca = await readFile(certFile);
  const publicKey = new X509Certificate(ca).publicKey.export({
    type: "spki",
    format: "der",
  });
  const spki = createHash("sha256").update(publicKey).digest("base64");
  return { certFile, keyFile, ca, spki };
}
