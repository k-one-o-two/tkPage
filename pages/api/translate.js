import { MongoClient } from "mongodb";

// Finnish -> English translations of map popup texts, persisted in MongoDB so
// each distinct string is sent to DeepL only once, ever.
//
// POST { texts: string[] }  ->  { translations: { [finnish]: english } }

const MAX_TEXTS = 20;
const MAX_TEXT_LENGTH = 2000;

// Reuse the connection across invocations of a warm serverless instance.
let clientPromise;
function getCollection() {
  if (!clientPromise) {
    clientPromise = new MongoClient(process.env.MONGODB_URI).connect();
    clientPromise.catch(() => {
      clientPromise = undefined;
    });
  }
  return clientPromise.then((client) =>
    client.db(process.env.MONGODB_DB || "tkpage").collection("translations"),
  );
}

async function deeplTranslate(texts) {
  const key = process.env.DEEPL_API_KEY;
  // Free-tier keys end in ":fx" and use a separate host.
  const host = key.endsWith(":fx")
    ? "https://api-free.deepl.com"
    : "https://api.deepl.com";
  const response = await fetch(`${host}/v2/translate`, {
    method: "POST",
    headers: {
      Authorization: `DeepL-Auth-Key ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      text: texts,
      source_lang: "FI",
      target_lang: "EN-GB",
    }),
  });
  if (!response.ok) {
    throw new Error(`DeepL ${response.status}: ${await response.text()}`);
  }
  const { translations } = await response.json();
  return translations.map((t) => t.text);
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const texts = [
    ...new Set(
      (Array.isArray(req.body?.texts) ? req.body.texts : [])
        .filter((t) => typeof t === "string")
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  ];
  if (texts.length === 0) {
    return res.status(400).json({ error: "Missing 'texts'" });
  }
  if (
    texts.length > MAX_TEXTS ||
    texts.some((t) => t.length > MAX_TEXT_LENGTH)
  ) {
    return res.status(413).json({ error: "Too many or too long texts" });
  }

  try {
    const collection = await getCollection();
    const translations = {};
    const stored = await collection
      .find({ _id: { $in: texts } }, { projection: { en: 1 } })
      .toArray();
    for (const doc of stored) translations[doc._id] = doc.en;

    const missing = texts.filter((t) => !(t in translations));
    if (missing.length > 0) {
      if (!process.env.DEEPL_API_KEY) {
        throw new Error("DEEPL_API_KEY is not set");
      }
      const english = await deeplTranslate(missing);
      await collection.bulkWrite(
        missing.map((fi, i) => ({
          updateOne: {
            filter: { _id: fi },
            update: {
              $setOnInsert: { en: english[i], createdAt: new Date() },
            },
            upsert: true,
          },
        })),
        { ordered: false },
      );
      missing.forEach((fi, i) => {
        translations[fi] = english[i];
      });
    }

    return res.status(200).json({ translations });
  } catch (error) {
    console.error("Translation failed:", error);
    return res.status(502).json({ error: "Translation failed" });
  }
}
