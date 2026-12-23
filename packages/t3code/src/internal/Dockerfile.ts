import type { AppProps } from "../App.ts";
import { CLIENT_DIR, ICON, LAUNCHER, PROGRAM_DIR, UI_DIR } from "./AppDirectory.ts";

export const PORT = 3000;

/**
 * Claude Code refuses to work unattended as root, so the app runs as the user
 * every Node.js image has. The container starts as root, because platforms
 * mount an empty volume as root's. The home directory is on the volume too:
 * agents keep their sign-ins and what they know of a chat there.
 */
const START = [
  "set -e",
  'export HOME="$T3CODE_HOME/home"',
  'mkdir -p "$HOME"',
  'if [ "$(id -u)" = 0 ]; then chown node: "$T3CODE_HOME" "$HOME"',
  'exec setpriv --reuid=node --regid=node --init-groups "$@"',
  "fi",
  'exec "$@"',
].join("; ");

/**
 * T3 Code is downloaded and the client assembled in a layer of their own, which
 * an edit to the product's code leaves cached.
 *
 * Copied files keep the modes of the machine that wrote them, which may be
 * private to its user. Each `chmod` touches those alone, because it would put a
 * second copy of the release in the image.
 */
export const dockerfile = (props: AppProps, files: ReadonlyMap<string, unknown>) => {
  const product = [...(props.ui ? [UI_DIR] : []), ...(props.main ? [PROGRAM_DIR] : [])];
  return [
    `FROM ${props.image ?? "node:24-bookworm"}`,
    "USER root",
    "WORKDIR /app",
    `COPY app.json ${LAUNCHER} ${files.has(ICON) ? `${ICON} ` : ""}./`,
    ...(files.has(ICON) ? [`COPY ${CLIENT_DIR} ./${CLIENT_DIR}`] : []),
    `RUN chmod -R a+rX . && node ${LAUNCHER} prepare`,
    ...product.map((directory) => `COPY ${directory} ./${directory}`),
    ...(product.length > 0 ? [`RUN chmod -R a+rX ${product.join(" ")}`] : []),
    `ENV HOST=0.0.0.0 PORT=${PORT} T3CODE_HOME=/data`,
    `EXPOSE ${PORT}`,
    `ENTRYPOINT ${JSON.stringify(["sh", "-c", START, "sh", "node", `/app/${LAUNCHER}`, "serve"])}`,
    "",
  ].join("\n");
};
