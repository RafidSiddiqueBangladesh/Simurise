import { GoogleGenAI, Type } from '@google/genai';
import dotenv from 'dotenv';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';

dotenv.config();

const PORT = 3000;
const CACHE_DIR = path.resolve(process.cwd(), '.cache', 'mediapipe');

const MEDIAPIPE_MODEL_URLS: Record<string, string> = {
  'hand_landmarker.task':
    'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
  'face_landmarker.task':
    'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
};

function getGeminiClient(apiVersion?: string): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    ...(apiVersion ? { apiVersion } : {}),
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '12mb' }));

  // Serve MediaPipe WASM runtime locally from installed @mediapipe/tasks-vision package
  const wasmDir = path.resolve(process.cwd(), 'node_modules', '@mediapipe', 'tasks-vision', 'wasm');
  if (fs.existsSync(wasmDir)) {
    app.use('/mediapipe-wasm', express.static(wasmDir));
  }

  // Serve public assets (including attached PDF)
  const publicDir = path.resolve(process.cwd(), 'public');
  if (fs.existsSync(publicDir)) {
    app.use(express.static(publicDir));
  }

  // Proxy & locally cache official Google MediaPipe task models so browser loads cleanly
  app.get('/api/mediapipe/models/:filename', async (req, res) => {
    const filename = req.params.filename;
    const remoteUrl = MEDIAPIPE_MODEL_URLS[filename];
    if (!remoteUrl) {
      res.status(404).json({ error: 'Unknown MediaPipe model requested.' });
      return;
    }

    try {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      const cachedPath = path.join(CACHE_DIR, filename);

      if (fs.existsSync(cachedPath)) {
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        fs.createReadStream(cachedPath).pipe(res);
        return;
      }

      const upstream = await fetch(remoteUrl);
      if (!upstream.ok) {
        res.status(502).json({ error: `Failed to fetch MediaPipe model: ${upstream.status}` });
        return;
      }

      const arrayBuffer = await upstream.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      fs.writeFileSync(cachedPath, buffer);

      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(buffer);
    } catch (error) {
      console.error('MediaPipe model proxy error:', error);
      res.status(500).json({ error: 'Failed to load MediaPipe model.' });
    }
  });

  // Translate any spoken Bangla/English text into Bangla Sign Language (BdSL) step sequence
  app.post('/api/translate-to-sign', async (req, res) => {
    try {
      const { text, availableSigns } = req.body as {
        text?: string;
        availableSigns?: Array<{ id: string; bangla: string; english: string }>;
      };

      if (!text || !text.trim()) {
        res.status(400).json({ error: 'Text is required.' });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.json({ usedGemini: false, steps: null });
        return;
      }

      const lexiconSummary = (availableSigns || [])
        .map((s) => `${s.id}: ${s.bangla} (${s.english})`)
        .join('\n');

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: `Translate the following spoken message into a natural Bangla Sign Language (BdSL) sequence using the reference PDF signs whenever possible.\n\nSpoken message: "${text.trim()}"\n\nAvailable PDF Signs:\n${lexiconSummary}`,
        config: {
          systemInstruction:
            'You are an expert Bangla Sign Language (BdSL / বাংলা ইশারা ভাষা) interpreter trained on the BBDN Inclusive TVET Disability Inclusion Manual. Given any Bangla or English sentence, break it down into an ordered list of BdSL sign steps. Map concepts to the exact signId from Available PDF Signs whenever a semantic match exists (e.g. "help me" -> ["shahajjo", "ami"], "how are you" -> ["apni", "kemon_acho"], "my mother is at home" -> ["amar", "ma", "basha"]). If a word has no exact signId (like a proper noun or rare word), set signId to "fingerspell" or "custom" and provide clear Bangla and English explanations of how to sign it.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              banglaNormalized: {
                type: Type.STRING,
                description: 'Natural Bangla version of the spoken sentence.',
              },
              englishNormalized: {
                type: Type.STRING,
                description: 'Natural English translation of the spoken sentence.',
              },
              steps: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    signId: {
                      type: Type.STRING,
                      description: 'Exact signId from Available PDF Signs, or "fingerspell" / "custom".',
                    },
                    spokenToken: {
                      type: Type.STRING,
                      description: 'The word or phrase being expressed.',
                    },
                    explanationBn: {
                      type: Type.STRING,
                      description: 'Brief Bangla explanation of how the sign expresses this word.',
                    },
                    explanationEn: {
                      type: Type.STRING,
                      description: 'Brief English explanation of how the sign expresses this word.',
                    },
                  },
                },
              },
            },
          },
        },
      });

      const parsed = JSON.parse((response.text ?? '{}').trim());
      res.json({ usedGemini: true, ...parsed });
    } catch (error) {
      console.error('translate-to-sign error:', error);
      res.json({ usedGemini: false, steps: null });
    }
  });

  // Compose natural Bangla & English sentence from detected sign glosses
  app.post('/api/compose-bangla', async (req, res) => {
    try {
      const { tokens } = req.body as { tokens?: string[] };
      if (!tokens || tokens.length === 0) {
        res.status(400).json({ error: 'Sign tokens are required.' });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.json({
          banglaText: tokens.join(' '),
          englishText: tokens.join(' '),
          usedGemini: false,
        });
        return;
      }

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: `Convert these sequential Bangla Sign Language (BdSL) gloss tokens into a natural, grammatically smooth Bangla sentence and an English translation.\nTokens: ${JSON.stringify(tokens)}`,
        config: {
          systemInstruction:
            'You convert Bangla Sign Language gloss sequences (which often omit auxiliary verbs or inflections) into natural, polite, grammatically accurate Bangla sentences and concise English equivalents.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              banglaText: { type: Type.STRING },
              englishText: { type: Type.STRING },
            },
          },
        },
      });

      const parsed = JSON.parse((response.text ?? '{}').trim());
      res.json({
        banglaText: parsed.banglaText || tokens.join(' '),
        englishText: parsed.englishText || tokens.join(' '),
        usedGemini: true,
      });
    } catch (error) {
      console.error('compose-bangla error:', error);
      res.json({
        banglaText: (req.body?.tokens || []).join(' '),
        englishText: (req.body?.tokens || []).join(' '),
        usedGemini: false,
      });
    }
  });

  // Multimodal image sign recognition helper against PDF signs
  app.post('/api/interpret-sign-image', async (req, res) => {
    try {
      const { imageBase64, mimeType, availableSigns } = req.body as {
        imageBase64?: string;
        mimeType?: string;
        availableSigns?: Array<{ id: string; bangla: string; english: string; desc: string }>;
      };

      if (!imageBase64) {
        res.status(400).json({ error: 'Image data is required.' });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({ error: 'Gemini API key is not configured on the server.' });
        return;
      }

      const cleanBase64 = imageBase64.replace(/^data:[^;]+;base64,/, '');
      const lexiconList = (availableSigns || [])
        .slice(0, 100)
        .map((s) => `${s.id} => ${s.bangla} (${s.english}): ${s.desc}`)
        .join('\n');

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: mimeType || 'image/jpeg',
                data: cleanBase64,
              },
            },
            {
              text: `Identify which Bangla Sign Language (BdSL) sign from the list below is being performed in this image. Return the closest signId, Bangla meaning, English meaning, and hand shape observation.\n\nReference BdSL Signs:\n${lexiconList}`,
            },
          ],
        },
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              signId: { type: Type.STRING },
              bangla: { type: Type.STRING },
              english: { type: Type.STRING },
              confidence: { type: Type.NUMBER },
              observationBn: { type: Type.STRING },
            },
          },
        },
      });

      const parsed = JSON.parse((response.text ?? '{}').trim());
      res.json(parsed);
    } catch (error) {
      console.error('interpret-sign-image error:', error);
      res.status(500).json({ error: 'Failed to analyze sign image.' });
    }
  });

  // Audio transcription fallback using gemini-3.5-transcribe
  app.post('/api/transcribe-speech', async (req, res) => {
    try {
      const { audioBase64, mimeType } = req.body as {
        audioBase64?: string;
        mimeType?: string;
      };

      if (!audioBase64) {
        res.status(400).json({ error: 'Audio data is required.' });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({ error: 'Gemini API key not configured for audio transcription.' });
        return;
      }

      const cleanBase64 = audioBase64.replace(/^data:[^;]+;base64,/, '');
      const response = await ai.models.generateContent({
        model: 'gemini-3.5-transcribe',
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: mimeType || 'audio/webm',
                data: cleanBase64,
              },
            },
            {
              text: 'Transcribe this speech accurately in Bangla or English (whichever language is spoken). Output only the spoken transcript.',
            },
          ],
        },
      });

      res.json({ text: (response.text ?? '').trim() });
    } catch (error) {
      console.error('transcribe-speech error:', error);
      res.status(500).json({ error: 'Failed to transcribe speech audio.' });
    }
  });

  // Bangla TTS using gemini-3.8-flash-lite-tts
  app.post('/api/tts-bangla', async (req, res) => {
    try {
      const { text } = req.body as { text?: string };
      if (!text || !text.trim()) {
        res.status(400).json({ error: 'Text is required for TTS.' });
        return;
      }

      const ai = getGeminiClient('v1beta');
      if (!ai) {
        res.status(503).json({ error: 'Gemini API key not configured.' });
        return;
      }

      const response = await ai.models.generateContent({
        model: 'gemini-3.8-flash-lite-tts',
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: text.trim(),
                speechMetadata: {
                  style: 'Clear, warm, natural Bangla/English interpreter voice',
                },
              },
            ],
          },
        ],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: 'Kore' },
            },
          },
        },
      });

      const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (!base64Audio) {
        res.status(500).json({ error: 'No audio returned by TTS model.' });
        return;
      }

      res.json({ audioBase64: base64Audio, mimeType: 'audio/wav' });
    } catch (error) {
      console.error('tts-bangla error:', error);
      res.status(500).json({ error: 'TTS generation failed.' });
    }
  });

  // Dev Vite middleware or production static files
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`SignTalk server listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start SignTalk server:', err);
  process.exit(1);
});
