export function customerName(value?: string | null) {
  const name = value?.normalize("NFC").trim().replace(/\s+/gu, " ")
  if (!name || name.length > 60 || !/^\p{L}[\p{L}\p{M} .’'-]*$/u.test(name)) return
  if ((name.match(/\p{L}/gu)?.length ?? 0) < 2 || name.split(" ").length > 6) return
  if (/^(?:unknown|user|test|admin|customer|pelanggan|anonymous|whatsapp|no name|none|null|undefined|nama|me|new lead|someone|guest|hi|halo|hello|asdf|xyz|qwerty|(\p{L})\1+)$/iu.test(name)) return
  return name
}

export function introduction(language: string | undefined, name: string | undefined) {
  const first = name && (/\p{Script=Han}/u.test(name) ? name : name.split(" ")[0])
  switch (language) {
    case "English": return first ? "Hi " + first + "! How can I help you today?" : "Hi! What should I call you?"
    case "French": return first ? "Bonjour " + first + " ! Comment puis-je vous aider ?" : "Bonjour ! Comment puis-je vous appeler ?"
    case "Spanish": return first ? "¡Hola, " + first + "! ¿En qué puedo ayudarte?" : "¡Hola! ¿Cómo te llamas?"
    case "Chinese": return first ? first + "，您好！有什么可以帮您的吗？" : "您好！请问怎么称呼您？"
    default: return first ? "Halo, " + first + "! Ada yang bisa saya bantu hari ini?" : "Halo! Saya boleh panggil Anda siapa?"
  }
}
