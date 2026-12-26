import { storage } from './storage';
import { transcribeAudioLocal, checkLocalWhisperAvailable, warmupLocalWhisper } from './localWhisper';
import { postBuffer } from './httpClient';
import { CloudProvider, isProviderDown, markProviderDown, markProviderUp } from './providerHealth';

// Long dictations mean multi-MB uploads; on timeout we fall back to local Whisper
const STT_HTTP_TIMEOUT_MS = 20000;


function buildMultipart(
  fields: Record<string, string | undefined>,
  fileField: { name: string; filename: string; contentType: string; buffer: Buffer }
) {
  const boundary = '----GovoriBoundary' + Math.random().toString(36).substring(2);
  const chunks: Buffer[] = [];

  for (const [name, val] of Object.entries(fields)) {
    if (val === undefined || val === null) continue;
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${val}\r\n`,
        'utf-8'
      )
    );
  }

  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fileField.name}"; filename="${fileField.filename}"\r\nContent-Type: ${fileField.contentType}\r\n\r\n`,
      'utf-8'
    )
  );
  chunks.push(fileField.buffer);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf-8'));

  const body = Buffer.concat(chunks);
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body
  };
}

export interface TranscriptionResult {
  text: string;
  durationSeconds?: number;
  latencyMs: number;
  providerUsed?: string;
  isFallback?: boolean;
}

export async function transcribeAudio(audioBuffer: Buffer, mimeType = 'audio/wav'): Promise<TranscriptionResult> {
  const settings = storage.getSettings();
  const startTime = Date.now();

  const provider = settings.provider || 'groq';
  const speechLang = settings.language || 'ru';

  // 1. Direct Local Provider
  if (provider === 'local') {
    try {
      console.log(`[STT] Using local Whisper engine (${speechLang})...`);
      const localRes = await transcribeAudioLocal(audioBuffer, mimeType, speechLang);
      return {
        ...localRes,
        providerUsed: 'local'
      };
    } catch (err: any) {
      console.error('[STT] Local Whisper error:', err);
      throw new Error(`Локальный Whisper: ${err.message || 'ошибка выполнения'}`);
    }
  }

  // 2. Cloud Provider (Groq / OpenAI)
  const apiKey = provider === 'groq' ? settings.groqApiKey : settings.openaiApiKey;

  if (!apiKey) {
    // If no API key, try local whisper if available before complaining
    const localCheck = await checkLocalWhisperAvailable();
    if (localCheck.available) {
      console.log('[STT] No API key, seamlessly falling back to local Whisper...');
      const localRes = await transcribeAudioLocal(audioBuffer, mimeType, speechLang);
      return {
        ...localRes,
        providerUsed: 'local-fallback',
        isFallback: true
      };
    }

    // Throw instead of returning text: a "result" here would be typed into the user's app
    throw new Error('Укажите API-ключ Groq или OpenAI в настройках либо установите локальный Whisper');
  }

  // Provider recently unreachable: go straight to local instead of waiting on timeouts again
  const cloud: CloudProvider = provider === 'groq' ? 'groq' : 'openai';
  if (isProviderDown(cloud)) {
    try {
      return await attemptLocalFallback(audioBuffer, mimeType, startTime, speechLang);
    } catch (err) {
      console.warn('[STT] Local fallback unavailable, retrying cloud anyway:', err);
    }
  }

  const endpoint = provider === 'groq'
    ? 'https://api.groq.com/openai/v1/audio/transcriptions'
    : 'https://api.openai.com/v1/audio/transcriptions';

  const model = provider === 'groq' ? 'whisper-large-v3-turbo' : 'whisper-1';

  const isWebm = mimeType.includes('webm');
  const filename = isWebm ? 'audio.webm' : 'audio.wav';

  const fields: Record<string, string | undefined> = {
    model,
    response_format: 'verbose_json',
    temperature: '0.0'
  };
  if (speechLang !== 'auto') {
    fields.language = speechLang;
  }
  // NOTE: Do NOT inject English tech dictionary words into Whisper's `prompt`:
  // whisper-large-v3-turbo hallucinates prompt words (e.g. "Docker, FastAPI") on pauses/silence.
  // Exact dictionary casing is already applied post-transcription in cleanTextRules().

  const { contentType, body } = buildMultipart(fields, {
    name: 'file',
    filename,
    contentType: mimeType,
    buffer: audioBuffer
  });

  // Adaptive timeout: short clips fail over to local Whisper in 8s instead of waiting 20s
  const adaptiveTimeoutMs = Math.min(STT_HTTP_TIMEOUT_MS, Math.max(8000, Math.round(audioBuffer.length / 8)));

  try {
    let res;
    try {
      res = await postBuffer(
        endpoint,
        {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': contentType,
          'Content-Length': String(body.length)
        },
        body,
        adaptiveTimeoutMs
      );
      markProviderUp(cloud);
    } catch (netErr) {
      // Network-level failure (reset/timeout/DNS), not an HTTP error status
      markProviderDown(cloud);
      warmupLocalWhisper();
      throw netErr;
    }

    if (!res.ok) {
      const errorText = await res.text();
      const sanitizedError = errorText.replace(/(gsk_[a-zA-Z0-9]{6,}|sk-[a-zA-Z0-9]{6,})/g, '[KEY-REDACTED]');
      console.error(`[STT] ${provider} HTTP error ${res.status}:`, sanitizedError);
      // If server error or rate limit, attempt local fallback
      if (res.status >= 429) {
        return await attemptLocalFallback(audioBuffer, mimeType, startTime, speechLang);
      }
      if (res.status === 401) {
        throw new Error(`Неверный API-ключ ${provider.toUpperCase()} в настройках`);
      }
      throw new Error(`Ошибка распознавания (${provider}): ${res.status}`);
    }

    const data: any = await res.json();
    const latencyMs = Date.now() - startTime;
    let text = '';

    // With verbose_json, filter out hallucinated silence/loop segments at the source
    if (Array.isArray(data.segments) && data.segments.length > 0) {
      const kept = data.segments
        .filter((seg: any) => {
          const noSpeech = typeof seg.no_speech_prob === 'number' ? seg.no_speech_prob : 0;
          const avgLogProb = typeof seg.avg_logprob === 'number' ? seg.avg_logprob : 0;
          const compRatio = typeof seg.compression_ratio === 'number' ? seg.compression_ratio : 1;
          if (noSpeech > 0.78) return false;
          if (avgLogProb < -1.3) return false;
          if (compRatio > 2.4 && avgLogProb < -0.7) return false;
          return true;
        })
        .map((seg: any) => String(seg.text || '').trim())
        .filter(Boolean);
      text = kept.join(' ').trim();
    } else {
      text = (data.text || '').trim();
    }

    // Filter out Whisper silence hallucinations
    if (/^[.,!?:;'"\-_D]+$/.test(text) || text === 'S.T.A.R.' || text === 'Продолжение следует...') {
      text = '';
    }

    return {
      text,
      durationSeconds: data.duration,
      latencyMs,
      providerUsed: provider
    };
  } catch (err: any) {
    console.warn(`[STT] Cloud request failed (${err.message}). Checking offline fallback...`);
    try {
      return await attemptLocalFallback(audioBuffer, mimeType, startTime, speechLang);
    } catch (fallbackErr) {
      console.error('[STT] Offline fallback also unavailable:', fallbackErr);
      if (err?.message && !err.message.includes('fetch failed')) {
        throw err;
      }
      throw new Error('Нет подключения к сети и локальный движок недоступен');
    }
  }
}

async function attemptLocalFallback(
  audioBuffer: Buffer,
  mimeType: string,
  startTime: number,
  language = 'ru'
): Promise<TranscriptionResult> {
  const localCheck = await checkLocalWhisperAvailable();
  if (!localCheck.available) {
    throw new Error('Локальный движок не установлен');
  }

  console.log('[STT] Executing local Whisper offline fallback...');
  const localRes = await transcribeAudioLocal(audioBuffer, mimeType, language);
  return {
    ...localRes,
    providerUsed: 'local-fallback',
    isFallback: true
  };
}
