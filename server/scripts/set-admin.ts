// Sets the admin email and password in server/.env (the password is stored only as a scrypt hash).
// Usage: npm run admin:password
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { hashPassword } from "../src/auth.ts";

const envFile = path.resolve(import.meta.dirname, "../.env");
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const email = (await rl.question("Admin email: ")).trim().toLowerCase();
const password = await rl.question("Admin password (min 8 characters): ");
rl.close();
if (!email.includes("@") || password.length < 8) {
  console.error("Need a valid email and a password of at least 8 characters.");
  process.exit(1);
}

let text = fs.existsSync(envFile) ? fs.readFileSync(envFile, "utf8") : "";
const put = (key: string, value: string) => {
  const line = `${key}=${value}`;
  text = new RegExp(`^${key}=.*$`, "m").test(text) ? text.replace(new RegExp(`^${key}=.*$`, "m"), () => line) : `${text.trimEnd()}\n${line}\n`;
};
put("ADMIN_EMAIL", email);
put("ADMIN_PASSWORD_HASH", await hashPassword(password));
if (!/^SESSION_SECRET=.+$/m.test(text)) put("SESSION_SECRET", crypto.randomBytes(32).toString("hex"));
fs.writeFileSync(envFile, text);
console.log(`Saved the admin account for ${email} in server/.env. Restart the server to use it.`);
