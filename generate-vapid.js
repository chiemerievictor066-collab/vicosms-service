const webpush = require("web-push");
const k = webpush.generateVAPIDKeys();
console.log("VAPID_PUBLIC_KEY=" + k.publicKey);
console.log("VAPID_PRIVATE_KEY=" + k.privateKey);
console.log("\nKeep these in your environment and never change them: changing them breaks every existing subscription.");
