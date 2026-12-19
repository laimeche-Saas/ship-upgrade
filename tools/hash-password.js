// Usage : node tools/hash-password.js <mot-de-passe>
// Affiche le "salt" et le "hash" à copier dans data/users.json
const crypto = require("crypto");
const pwd = process.argv[2];
if (!pwd) { console.error("Usage : node tools/hash-password.js <mot-de-passe>"); process.exit(1); }
const salt = crypto.randomBytes(16).toString("hex");
console.log(JSON.stringify({ salt, hash: crypto.scryptSync(pwd, salt, 32).toString("hex") }, null, 2));
