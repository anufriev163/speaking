import { useState, useRef, useCallback, useEffect } from 'react';
import { encodeWAV, resampleTo16kHz } from '../utils/audioUtils';

// Keep mic stream warm for 45s between consecutive dictations for 0ms start latency
const WARM_MIC_IDLE_MS = 45000;
// Pure digital silence guard (muted hardware mic); never drops quiet human voices
const DIGITAL_SILENCE_RMS = 0.0012;

export interface UseAudioRecorderReturn {
  isRecording: boolean;
  audioVolume: number;
  startRecording: (preferredDeviceId?: string) => Promise<void>;
  stopRecording: () => Promise<Blob | null>;
}

function pickRecorderMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return undefined;
  }
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
  ];
  return candidates.find((t) => MediaRecorder.isTypeSupported(t));
}

export function useAudioRecorder(): UseAudioRecorderReturn {
  const [isRecording, setIsRecording] = useState(false);
  const [audioVolume, setAudioVolume] = useState(0);

  const isRecordingRef = useRef(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const animFrameRef = useRef<number | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const streamDeviceIdRef = useRef<string | undefined>(undefined);
  const idleReleaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const peakRmsRef = useRef<number>(0);
  const volumeBufferRef = useRef<Float32Array<ArrayBuffer> | null>(null);

  const releaseWarmStream = useCallback(() => {
    if (idleReleaseTimerRef.current) {
      clearTimeout(idleReleaseTimerRef.current);
      idleReleaseTimerRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (audioContextRef.current) {
      audioContextRef.current.close().catch(() => {});
      audioContextRef.current = null;
    }
    analyserRef.current = null;
    streamDeviceIdRef.current = undefined;
  }, []);

  useEffect(() => {
    return () => releaseWarmStream();
  }, [releaseWarmStream]);

  const updateVolume = useCallback(() => {
    if (!analyserRef.current || !isRecordingRef.current) {
      setAudioVolume(0);
      return;
    }

    const fftSize = analyserRef.current.fftSize;
    if (!volumeBufferRef.current || volumeBufferRef.current.length !== fftSize) {
      volumeBufferRef.current = new Float32Array(fftSize);
    }
    const dataArray = volumeBufferRef.current;
    analyserRef.current.getFloatTimeDomainData(dataArray);

    let sumSquares = 0;
    for (let i = 0; i < dataArray.length; i++) {
      sumSquares += dataArray[i] * dataArray[i];
    }
    const rms = Math.sqrt(sumSquares / dataArray.length);
    if (rms > peakRmsRef.current) {
      peakRmsRef.current = rms;
    }

    // Strict noise gate: room silence/hiss is < 0.015; human voice starts > 0.025
    const NOISE_GATE = 0.016;
    const normalized = rms < NOISE_GATE ? 0 : Math.min(1, (rms - NOISE_GATE) * 4.5);
    setAudioVolume(normalized);

    animFrameRef.current = requestAnimationFrame(updateVolume);
  }, []);

  const startRecording = useCallback(async (cachedDeviceId?: string) => {
    try {
      if (idleReleaseTimerRef.current) {
        clearTimeout(idleReleaseTimerRef.current);
        idleReleaseTimerRef.current = null;
      }

      // Use cached deviceId when provided to avoid an IPC round-trip on every start
      let preferredDeviceId: string | undefined =
        cachedDeviceId && cachedDeviceId !== 'default' ? cachedDeviceId : undefined;
      if (cachedDeviceId === undefined) {
        try {
          const s = await window.govoriAPI?.getSettings?.();
          if (s?.selectedMicId && s.selectedMicId !== 'default') {
            preferredDeviceId = s.selectedMicId;
          }
        } catch {}
      }

      // Reuse warm stream if same mic and track is still live (0ms startup!)
      const existingTracks = streamRef.current?.getAudioTracks() || [];
      const canReuse =
        Boolean(streamRef.current) &&
        existingTracks.length > 0 &&
        existingTracks[0].readyState === 'live' &&
        streamDeviceIdRef.current === preferredDeviceId &&
        Boolean(audioContextRef.current && audioContextRef.current.state !== 'closed' && analyserRef.current);

      let stream: MediaStream;
      if (canReuse && streamRef.current) {
        stream = streamRef.current;
        existingTracks.forEach((t) => { t.enabled = true; });
        if (audioContextRef.current?.state === 'suspended') {
          await audioContextRef.current.resume().catch(() => {});
        }
      } else {
        releaseWarmStream();

        // Try high-quality constraints first; gracefully fallback to basic audio on older sound cards
        const audioConstraints: MediaTrackConstraints = {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        };
        if (preferredDeviceId) {
          audioConstraints.deviceId = { exact: preferredDeviceId };
        }

        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: audioConstraints
          });
        } catch (errConstraints) {
          console.warn('[Audio] Advanced constraints failed on this audio device, falling back to standard audio:', errConstraints);
          stream = await navigator.mediaDevices.getUserMedia({
            audio: preferredDeviceId ? { deviceId: { exact: preferredDeviceId } } : true
          });
        }
        streamRef.current = stream;
        streamDeviceIdRef.current = preferredDeviceId;

        const audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();
        audioContextRef.current = audioCtx;

        // 85Hz High-pass filter removes sub-bass rumble, desk thumps, 50/60Hz AC hum
        const highpass = audioCtx.createBiquadFilter();
        highpass.type = 'highpass';
        highpass.frequency.value = 85;

        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 256;
        analyserRef.current = analyser;

        const source = audioCtx.createMediaStreamSource(stream);
        source.connect(highpass);
        highpass.connect(analyser);
      }

      const mimeType = pickRecorderMimeType();
      const recorderOptions: MediaRecorderOptions = mimeType
        ? { mimeType, audioBitsPerSecond: 24000 }
        : { audioBitsPerSecond: 24000 };
      const recorder = new MediaRecorder(stream, recorderOptions);
      mediaRecorderRef.current = recorder;
      audioChunksRef.current = [];
      peakRmsRef.current = 0;

      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) {
          audioChunksRef.current.push(e.data);
        }
      };

      recorder.start(100);
      isRecordingRef.current = true;
      setIsRecording(true);

      animFrameRef.current = requestAnimationFrame(updateVolume);
    } catch (err) {
      releaseWarmStream();
      console.error('[Audio] Failed to access microphone:', err);
      throw err;
    }
  }, [updateVolume, releaseWarmStream]);

  const stopRecording = useCallback((): Promise<Blob | null> => {
    return new Promise((resolve) => {
      isRecordingRef.current = false;
      setIsRecording(false);
      if (animFrameRef.current) {
        cancelAnimationFrame(animFrameRef.current);
        animFrameRef.current = null;
      }
      setAudioVolume(0);

      const recorder = mediaRecorderRef.current;
      if (!recorder || recorder.state === 'inactive') {
        resolve(null);
        return;
      }

      const recorderMime = recorder.mimeType || 'audio/webm';
      const peakRms = peakRmsRef.current;

      recorder.onstop = async () => {
        try {
          const rawBlob = new Blob(audioChunksRef.current, { type: recorderMime });

          // Keep mic stream warm briefly (muted) for instant next start, then release automatically
          if (streamRef.current) {
            streamRef.current.getAudioTracks().forEach((t) => { t.enabled = false; });
          }
          if (idleReleaseTimerRef.current) clearTimeout(idleReleaseTimerRef.current);
          idleReleaseTimerRef.current = setTimeout(releaseWarmStream, WARM_MIC_IDLE_MS);

          // Reject if genuinely empty or completely muted hardware mic
          if (rawBlob.size < 150 || (peakRms > 0 && peakRms < DIGITAL_SILENCE_RMS)) {
            setIsRecording(false);
            resolve(null);
            return;
          }

          // Fast path: Groq, OpenAI, and faster-whisper all accept WebM/Opus natively.
          // Skipping decode + 16kHz resample + WAV encode saves 150-500ms and shrinks upload size ~8-10x.
          if (recorderMime.includes('webm')) {
            setIsRecording(false);
            resolve(new Blob(audioChunksRef.current, { type: 'audio/webm' }));
            return;
          }

          let audioCtx = audioContextRef.current;
          const createdTempCtx = !audioCtx || audioCtx.state === 'closed';
          if (createdTempCtx) {
            audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();
          }

          try {
            const arrayBuffer = await rawBlob.arrayBuffer();
            const decodedBuffer = await audioCtx!.decodeAudioData(arrayBuffer);
            const samples16k = await resampleTo16kHz(decodedBuffer);
            const wavBlob = encodeWAV(samples16k, 16000);
            setIsRecording(false);
            resolve(wavBlob);
          } catch (err) {
            console.warn('[Audio] Error processing audio to 16kHz WAV, falling back to raw blob:', err);
            const fallbackBlob = new Blob(audioChunksRef.current, { type: 'audio/webm' });
            setIsRecording(false);
            resolve(fallbackBlob);
          } finally {
            if (createdTempCtx && audioCtx) {
              audioCtx.close().catch(() => {});
            }
          }
        } catch (outerErr) {
          console.error('[Audio] Unexpected recorder onstop error:', outerErr);
          setIsRecording(false);
          resolve(null);
        }
      };

      recorder.stop();
    });
  }, [releaseWarmStream]);

  return {
    isRecording,
    audioVolume,
    startRecording,
    stopRecording
  };
}
