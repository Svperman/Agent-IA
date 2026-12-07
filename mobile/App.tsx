import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import * as ImagePicker from 'expo-image-picker';
import * as SecureStore from 'expo-secure-store';
import * as WebBrowser from 'expo-web-browser';
import { StatusBar } from 'expo-status-bar';
import React, { useEffect, useRef, useState } from 'react';
import {
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

WebBrowser.maybeCompleteAuthSession();

type Message = {
  id: string;
  role: 'user' | 'model';
  text: string;
  files?: { name: string; previewUri?: string }[];
};

// Pièce jointe prête à partir : mêmes limites que le serveur (mobile-server.js).
type Attachment = {
  id: string;
  name: string;
  mimeType: string;
  data: string; // base64
  size: number;
  previewUri?: string;
};
const MAX_ATTACHMENTS = 5;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENTS_TOTAL_BYTES = 15 * 1024 * 1024;

function base64Size(data: string) {
  return Math.floor((data.length * 3) / 4) - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
}

function guessMimeType(name: string) {
  const ext = name.split('.').pop()?.toLowerCase() || '';
  const known: Record<string, string> = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
    heic: 'image/heic', heif: 'image/heif', pdf: 'application/pdf',
    txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json',
  };
  return known[ext] || 'application/octet-stream';
}

type Mode = 'assistant' | 'code' | 'network' | 'science';
type AgentResult =
  | { type: 'answer'; text: string }
  | { type: 'approval'; approvalId: string; label: string; preview: string }
  | { type: 'error'; error: string };
type PendingApproval = Extract<AgentResult, { type: 'approval' }>;

const suggestions = [
  { mode: 'code' as const, text: 'Aide-moi à examiner ce projet et améliorer une partie du code.' },
  { mode: 'science' as const, text: 'Explique-moi un concept scientifique avec ses incertitudes.' },
  { mode: 'network' as const, text: 'Aide-moi à diagnostiquer mon Wi-Fi, étape par étape.' },
];
const modes: { id: Mode; label: string }[] = [
  { id: 'assistant', label: 'Assistant' },
  { id: 'code', label: 'Code' },
  { id: 'network', label: 'Réseau' },
  { id: 'science', label: 'Sciences' },
];

function createSessionId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function parseAgentResult(value: unknown): AgentResult {
  if (typeof value !== 'object' || value === null) {
    throw new Error('Réponse invalide du serveur.');
  }
  const result = value as Record<string, unknown>;
  if (result.type === 'answer' && typeof result.text === 'string') {
    return { type: 'answer', text: result.text };
  }
  if (
    result.type === 'approval' &&
    typeof result.approvalId === 'string' &&
    typeof result.label === 'string' &&
    typeof result.preview === 'string'
  ) {
    return {
      type: 'approval',
      approvalId: result.approvalId,
      label: result.label,
      preview: result.preview,
    };
  }
  if (result.type === 'error' && typeof result.error === 'string') {
    return { type: 'error', error: result.error };
  }
  throw new Error('Format de réponse inconnu du serveur.');
}

export default function App() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState('');
  const [serverUrl, setServerUrl] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [sessionId, setSessionId] = useState(createSessionId);
  const [mode, setMode] = useState<Mode>('assistant');
  const [pendingApproval, setPendingApproval] = useState<PendingApproval | null>(null);
  const [settingsVisible, setSettingsVisible] = useState(false);
  const [authOptions, setAuthOptions] = useState({
    providers: [] as string[],
    emailAuthEnabled: false,
    authRequired: false,
  });
  const [authBusy, setAuthBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState('À configurer');
  const [settingsError, setSettingsError] = useState('');
  const [chatError, setChatError] = useState('');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [attachMenuVisible, setAttachMenuVisible] = useState(false);
  const scrollRef = useRef<React.ElementRef<typeof ScrollView>>(null);

  useEffect(() => {
    scrollRef.current?.scrollToEnd({ animated: true });
  }, [messages, loading]);

  useEffect(() => {
    async function restoreConnection() {
      try {
        const [savedUrl, savedToken] = await Promise.all([
          SecureStore.getItemAsync('atelier-server-url'),
          SecureStore.getItemAsync('atelier-access-token'),
        ]);
        if (savedUrl) setServerUrl(savedUrl);
        if (savedToken) {
          setAccessToken(savedToken);
          setConnectionStatus('Session restaurée');
        }
      } catch {
        setSettingsError('Impossible de restaurer la connexion sécurisée.');
      }
    }
    restoreConnection();
  }, []);

  function normalizedUrl() {
    return serverUrl.trim().replace(/\/+$/, '');
  }

  function applyAgentResult(value: unknown) {
    const result = parseAgentResult(value);
    if (result.type === 'approval') {
      setPendingApproval(result);
      return;
    }
    if (result.type === 'error') throw new Error(result.error);
    setPendingApproval(null);
    setMessages((current) => [
      ...current,
      { id: `${Date.now()}-model`, role: 'model', text: result.text },
    ]);
  }

  async function saveSettings() {
    const url = normalizedUrl();
    if (!/^https?:\/\/.+/.test(url)) {
      setSettingsError('Entre une URL complète, par exemple http://192.168.1.20:4173.');
      return;
    }
    try {
      await SecureStore.setItemAsync('atelier-server-url', url);
      if (accessToken.trim()) {
        await SecureStore.setItemAsync('atelier-access-token', accessToken.trim());
      } else {
        await SecureStore.deleteItemAsync('atelier-access-token');
      }
    } catch {
      setSettingsError('Impossible d’enregistrer la connexion sécurisée.');
      return;
    }
    setServerUrl(url);
    setAccessToken(accessToken.trim());
    setConnectionStatus('Configuration enregistrée');
    setSettingsError('');
    setSettingsVisible(false);
  }

  async function testConnection() {
    const url = normalizedUrl();
    if (!/^https?:\/\/.+/.test(url)) {
      setSettingsError('Entre une URL complète, par exemple http://192.168.1.20:4173.');
      return;
    }

    setSettingsError('');
    setConnectionStatus('Connexion…');
    try {
      const statusResponse = await fetch(`${url}/api/status`);
      const status = await statusResponse.json();
      if (!statusResponse.ok) {
        throw new Error(`Erreur HTTP ${statusResponse.status}.`);
      }
      setAuthOptions({
        providers: Array.isArray(status.oauthProviders) ? status.oauthProviders : [],
        emailAuthEnabled: status.emailAuthEnabled === true,
        authRequired: status.authRequired === true,
      });
      await SecureStore.setItemAsync('atelier-server-url', url);
      setServerUrl(url);
      if (accessToken.trim()) {
        const response = await fetch(`${url}/health`, {
          headers: { Authorization: `Bearer ${accessToken.trim()}` },
        });
        if (!response.ok) {
          throw new Error(
            response.status === 401
              ? 'Session refusée. Connecte-toi de nouveau.'
              : response.status === 429
                ? 'Trop de tentatives. Réessaie dans 15 minutes.'
                : `Erreur HTTP ${response.status}.`
          );
        }
        setConnectionStatus('PC connecté');
      } else if (status.authRequired) {
        setConnectionStatus('Connexion requise');
      } else {
        setConnectionStatus('Serveur détecté');
      }
      setSettingsError('');
    } catch (error) {
      setConnectionStatus('Hors ligne');
      setSettingsError(
        error instanceof Error
          ? `${error.message} Vérifie l’adresse et le réseau Wi-Fi.`
          : 'Connexion impossible. Vérifie le serveur et le réseau Wi-Fi.'
      );
    }
  }

  async function startNativeAuth(provider?: string) {
    const url = normalizedUrl();
    if (!/^https?:\/\/.+/.test(url)) {
      setSettingsError('Entre et teste d’abord l’adresse du serveur.');
      return;
    }
    setSettingsError('');
    setAuthBusy(true);
    try {
      const statusResponse = await fetch(`${url}/api/status`);
      const status = await statusResponse.json();
      if (!statusResponse.ok) throw new Error(`Erreur HTTP ${statusResponse.status}.`);
      const providers = Array.isArray(status.oauthProviders) ? status.oauthProviders : [];
      setAuthOptions({
        providers,
        emailAuthEnabled: status.emailAuthEnabled === true,
        authRequired: status.authRequired === true,
      });
      if (provider && !providers.includes(provider)) {
        throw new Error(`La connexion ${provider} n’est pas configurée sur le serveur.`);
      }
      if (!provider && status.emailAuthEnabled !== true) {
        throw new Error('Inscription et connexion par e-mail non configurées sur le serveur.');
      }
      await SecureStore.setItemAsync('atelier-server-url', url);
      const redirectUri = 'atelieria://oauth';
      const startUrl = provider
        ? `${url}/auth/${provider}?flow=native&redirect_uri=${encodeURIComponent(redirectUri)}`
        : `${url}/?native=1&redirect_uri=${encodeURIComponent(redirectUri)}`;
      const result = await WebBrowser.openAuthSessionAsync(startUrl, redirectUri);
      if (result.type !== 'success' || !result.url) return;
      const ticket = new URL(result.url).searchParams.get('ticket');
      if (!ticket) throw new Error('Le serveur n’a pas renvoyé le ticket de connexion.');
      const exchangeResponse = await fetch(`${url}/api/auth/native/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket }),
      });
      const exchange = await exchangeResponse.json();
      if (!exchangeResponse.ok || typeof exchange.accessToken !== 'string') {
        throw new Error(
          typeof exchange.error === 'string' ? exchange.error : 'Échange du ticket impossible.'
        );
      }
      await SecureStore.setItemAsync('atelier-access-token', exchange.accessToken);
      setServerUrl(url);
      setAccessToken(exchange.accessToken);
      setConnectionStatus('PC connecté');
      setSettingsVisible(false);
    } catch (error) {
      setSettingsError(
        error instanceof Error ? error.message : 'La connexion au compte a échoué.'
      );
    } finally {
      setAuthBusy(false);
    }
  }

  async function signOutNative() {
    let revocationError = '';
    try {
      const url = normalizedUrl();
      if (accessToken) {
        const response = await fetch(`${url}/api/logout`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: '{}',
        });
        if (!response.ok) revocationError = 'La session serveur était déjà expirée.';
      }
    } catch {
      revocationError = 'Serveur indisponible; le jeton sera supprimé de cet appareil.';
    }
    try {
      await SecureStore.deleteItemAsync('atelier-access-token');
      setAccessToken('');
      setConnectionStatus('Déconnecté');
      setSettingsError(revocationError);
    } catch {
      setSettingsError('Impossible de supprimer le jeton sécurisé de cet appareil.');
    }
  }

  // Ajoute des fichiers à la liste d'attente en respectant les limites du serveur.
  function addAttachments(incoming: Attachment[]) {
    setAttachments((current) => {
      const next = [...current];
      let total = current.reduce((sum, file) => sum + file.size, 0);
      for (const file of incoming) {
        if (next.length >= MAX_ATTACHMENTS) {
          setChatError(`Maximum ${MAX_ATTACHMENTS} pièces jointes par message.`);
          break;
        }
        if (file.size > MAX_ATTACHMENT_BYTES) {
          setChatError(`« ${file.name} » dépasse 10 Mo.`);
          continue;
        }
        if (total + file.size > MAX_ATTACHMENTS_TOTAL_BYTES) {
          setChatError('Les pièces jointes dépassent 15 Mo au total.');
          continue;
        }
        total += file.size;
        next.push(file);
      }
      return next;
    });
  }

  function imageAssetsToAttachments(assets: ImagePicker.ImagePickerAsset[]) {
    return assets
      .filter((asset) => asset.base64)
      .map((asset, index) => {
        const data = asset.base64 as string;
        const name = asset.fileName || `photo-${Date.now()}-${index + 1}.jpg`;
        return {
          id: `${Date.now()}-${index}-${Math.random().toString(36).slice(2, 8)}`,
          name,
          mimeType: asset.mimeType || guessMimeType(name),
          data,
          size: base64Size(data),
          previewUri: asset.uri,
        };
      });
  }

  async function pickImages() {
    setAttachMenuVisible(false);
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) {
      setChatError('Autorise l’accès aux photos pour joindre une image.');
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsMultipleSelection: true,
      selectionLimit: MAX_ATTACHMENTS,
      base64: true,
      quality: 0.7,
    });
    if (!result.canceled) addAttachments(imageAssetsToAttachments(result.assets));
  }

  async function takePhoto() {
    setAttachMenuVisible(false);
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) {
      setChatError('Autorise l’appareil photo pour prendre une photo.');
      return;
    }
    const result = await ImagePicker.launchCameraAsync({ base64: true, quality: 0.7 });
    if (!result.canceled) addAttachments(imageAssetsToAttachments(result.assets));
  }

  async function pickFiles() {
    setAttachMenuVisible(false);
    const result = await DocumentPicker.getDocumentAsync({
      multiple: true,
      copyToCacheDirectory: true,
    });
    if (result.canceled) return;
    const files: Attachment[] = [];
    for (const [index, asset] of result.assets.entries()) {
      if (asset.size && asset.size > MAX_ATTACHMENT_BYTES) {
        setChatError(`« ${asset.name} » dépasse 10 Mo.`);
        continue;
      }
      try {
        const data = await new File(asset.uri).base64();
        const mimeType = asset.mimeType || guessMimeType(asset.name);
        files.push({
          id: `${Date.now()}-${index}-${Math.random().toString(36).slice(2, 8)}`,
          name: asset.name,
          mimeType,
          data,
          size: base64Size(data),
          previewUri: mimeType.startsWith('image/') ? asset.uri : undefined,
        });
      } catch {
        setChatError(`Impossible de lire « ${asset.name} ».`);
      }
    }
    addAttachments(files);
  }

  function removeAttachment(id: string) {
    setAttachments((current) => current.filter((file) => file.id !== id));
  }

  async function sendMessage(text = draft) {
    const prompt = text.trim();
    const files = attachments;
    if ((!prompt && files.length === 0) || loading) return;
    if (!serverUrl || !accessToken) {
      setSettingsVisible(true);
      setSettingsError('Configure d’abord la connexion au serveur sur ton PC.');
      return;
    }

    const userMessage: Message = {
      id: `${Date.now()}-user`,
      role: 'user',
      text: prompt,
      files: files.map((file) => ({ name: file.name, previewUri: file.previewUri })),
    };
    const nextMessages = [...messages, userMessage].slice(-30);
    setMessages(nextMessages);
    setDraft('');
    setAttachments([]);
    setChatError('');
    setLoading(true);

    try {
      const response = await fetch(`${normalizedUrl()}/api/chat`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          sessionId,
          message: prompt,
          mode,
          attachments: files.map(({ name, mimeType, data }) => ({ name, mimeType, data })),
        }),
      });
      const result = await response.json();
      if (!response.ok) {
        throw new Error(
          typeof result.error === 'string' ? result.error : `Erreur HTTP ${response.status}.`
        );
      }
      setConnectionStatus('PC connecté');
      applyAgentResult(result);
    } catch (error) {
      setMessages((current) => current.filter((message) => message.id !== userMessage.id));
      setDraft(prompt);
      setAttachments(files);
      setChatError(
        error instanceof Error
          ? error.message
          : 'La requête a échoué. Vérifie la connexion au serveur.'
      );
    } finally {
      setLoading(false);
    }
  }

  async function decideApproval(approve: boolean) {
    if (!pendingApproval || loading) return;
    setLoading(true);
    setChatError('');
    try {
      const response = await fetch(`${normalizedUrl()}/api/approval`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ approvalId: pendingApproval.approvalId, approve }),
      });
      const result = await response.json();
      if (!response.ok) {
        throw new Error(
          typeof result.error === 'string' ? result.error : `Erreur HTTP ${response.status}.`
        );
      }
      setPendingApproval(null);
      applyAgentResult(result);
    } catch (error) {
      setChatError(
        error instanceof Error ? error.message : 'La décision n’a pas pu être envoyée.'
      );
    } finally {
      setLoading(false);
    }
  }

  function startNewChat() {
    setMessages([]);
    setDraft('');
    setAttachments([]);
    setSessionId(createSessionId());
    setPendingApproval(null);
    setChatError('');
  }

  return (
    <View style={styles.screen}>
      <StatusBar style="light" />
      <View style={styles.header}>
        <View style={styles.brand}>
          <View style={styles.brandMark}><Text style={styles.brandMarkText}>A</Text></View>
          <View>
            <Text style={styles.brandTitle}>AGENT IA</Text>
            <Text style={styles.brandSubtitle}>TON ASSISTANT PERSONNEL</Text>
          </View>
        </View>
        <View style={styles.headerActions}>
          <Pressable accessibilityRole="button" onPress={startNewChat} style={styles.settingsButton}>
            <Text style={styles.settingsButtonText}>Nouveau</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              setSettingsError('');
              setSettingsVisible(true);
            }}
            style={styles.settingsButton}
          >
            <Text style={styles.settingsButtonText}>Connexion</Text>
          </Pressable>
        </View>
      </View>

      <View style={styles.connectionRow}>
        <View style={[styles.statusDot, connectionStatus === 'PC connecté' && styles.statusOnline]} />
        <Text style={styles.connectionText}>{connectionStatus}</Text>
        <Text style={styles.privateLabel}>GEMINI · SERVEUR PRIVÉ</Text>
      </View>
      <View style={styles.modeRow}>
        {modes.map((item) => (
          <Pressable
            accessibilityRole="button"
            key={item.id}
            onPress={() => setMode(item.id)}
            style={[styles.modeButton, mode === item.id && styles.modeButtonActive]}
          >
            <Text style={[styles.modeButtonText, mode === item.id && styles.modeButtonTextActive]}>
              {item.label}
            </Text>
          </Pressable>
        ))}
      </View>

      <ScrollView
        ref={scrollRef}
        style={styles.conversation}
        contentContainerStyle={styles.conversationContent}
        keyboardShouldPersistTaps="handled"
      >
        {messages.length === 0 ? (
          <View style={styles.welcome}>
            <Text style={styles.eyebrow}>PRÊT À T’AIDER</Text>
            <Text style={styles.welcomeTitle}>Que veux-tu{"\n"}construire aujourd’hui ?</Text>
            <Text style={styles.welcomeCopy}>
              Développement, sciences ou diagnostic de tes propres systèmes. Décris ton objectif
              et on avancera étape par étape.
            </Text>
            <View style={styles.suggestions}>
              {suggestions.map((suggestion) => (
                <Pressable
                  accessibilityRole="button"
                  key={suggestion.mode}
                  onPress={() => {
                    setMode(suggestion.mode);
                    setDraft(suggestion.text);
                  }}
                  style={styles.suggestion}
                >
                  <Text style={styles.suggestionText}>{suggestion.text}</Text>
                  <Text style={styles.suggestionArrow}>↗</Text>
                </Pressable>
              ))}
            </View>
            <Text style={styles.disclaimer}>
              Les réponses peuvent se tromper. Vérifie les informations importantes.
            </Text>
          </View>
        ) : (
          messages.map((message) => (
            <View
              key={message.id}
              style={[
                styles.messageRow,
                message.role === 'user' ? styles.userMessageRow : styles.modelMessageRow,
              ]}
            >
              {message.role === 'model' && <Text style={styles.messageAvatar}>A</Text>}
              <View
                style={[
                  styles.messageBubble,
                  message.role === 'user' ? styles.userBubble : styles.modelBubble,
                ]}
              >
                {message.text ? (
                  <Text
                    style={[
                      styles.messageText,
                      message.role === 'user' && styles.userMessageText,
                    ]}
                  >
                    {message.text}
                  </Text>
                ) : null}
                {message.files?.length ? (
                  <View style={styles.messageFiles}>
                    {message.files.map((file, index) =>
                      file.previewUri ? (
                        <Image
                          accessibilityLabel={file.name}
                          key={`${file.name}-${index}`}
                          source={{ uri: file.previewUri }}
                          style={styles.messageImage}
                        />
                      ) : (
                        <Text key={`${file.name}-${index}`} style={styles.messageFileName}>
                          📎 {file.name}
                        </Text>
                      )
                    )}
                  </View>
                ) : null}
              </View>
            </View>
          ))
        )}
        {loading && (
          <View style={[styles.messageRow, styles.modelMessageRow]}>
            <Text style={styles.messageAvatar}>A</Text>
            <View style={[styles.messageBubble, styles.modelBubble]}>
              <Text style={styles.loadingText}>Réflexion en cours…</Text>
            </View>
          </View>
        )}
        {pendingApproval ? (
          <View style={styles.approvalCard}>
            <Text style={styles.approvalHeading}>Action à autoriser</Text>
            <Text style={styles.approvalLabel}>{pendingApproval.label}</Text>
            <ScrollView
              nestedScrollEnabled
              style={styles.approvalPreview}
              contentContainerStyle={styles.approvalPreviewContent}
            >
              <Text style={styles.approvalPreviewText}>{pendingApproval.preview}</Text>
            </ScrollView>
            <View style={styles.approvalActions}>
              <Pressable
                disabled={loading}
                onPress={() => decideApproval(false)}
                style={styles.approvalReject}
              >
                <Text style={styles.approvalRejectText}>Refuser</Text>
              </Pressable>
              <Pressable
                disabled={loading}
                onPress={() => decideApproval(true)}
                style={styles.approvalConfirm}
              >
                <Text style={styles.approvalConfirmText}>Autoriser</Text>
              </Pressable>
            </View>
          </View>
        ) : null}
        {chatError ? <Text style={styles.chatError}>{chatError}</Text> : null}
      </ScrollView>

      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        {attachMenuVisible ? (
          <View style={styles.attachMenu}>
            <Pressable accessibilityRole="button" onPress={pickImages} style={styles.attachMenuItem}>
              <Text style={styles.attachMenuText}>🖼  Photos et images</Text>
            </Pressable>
            <Pressable accessibilityRole="button" onPress={takePhoto} style={styles.attachMenuItem}>
              <Text style={styles.attachMenuText}>📷  Prendre une photo</Text>
            </Pressable>
            <Pressable accessibilityRole="button" onPress={pickFiles} style={styles.attachMenuItem}>
              <Text style={styles.attachMenuText}>📎  Fichiers</Text>
            </Pressable>
          </View>
        ) : null}
        {attachments.length > 0 ? (
          <ScrollView
            horizontal
            contentContainerStyle={styles.chipsContent}
            showsHorizontalScrollIndicator={false}
            style={styles.chips}
          >
            {attachments.map((file) => (
              <View key={file.id} style={styles.chip}>
                {file.previewUri ? (
                  <Image source={{ uri: file.previewUri }} style={styles.chipImage} />
                ) : (
                  <Text style={styles.chipIcon}>📎</Text>
                )}
                <Text numberOfLines={1} style={styles.chipName}>{file.name}</Text>
                <Pressable
                  accessibilityLabel={`Retirer ${file.name}`}
                  accessibilityRole="button"
                  hitSlop={8}
                  onPress={() => removeAttachment(file.id)}
                >
                  <Text style={styles.chipRemove}>×</Text>
                </Pressable>
              </View>
            ))}
          </ScrollView>
        ) : null}
        <View style={styles.composer}>
          <Pressable
            accessibilityLabel="Ajouter des images ou des fichiers"
            accessibilityRole="button"
            disabled={loading}
            onPress={() => setAttachMenuVisible((visible) => !visible)}
            style={[styles.attachButton, attachMenuVisible && styles.attachButtonActive]}
          >
            <Text style={styles.attachButtonText}>{attachMenuVisible ? '×' : '+'}</Text>
          </Pressable>
          <TextInput
            accessibilityLabel="Message"
            multiline
            onChangeText={setDraft}
            onSubmitEditing={() => sendMessage()}
            placeholder="Écris ton message…"
            placeholderTextColor="#727B8E"
            returnKeyType="send"
            style={styles.input}
            value={draft}
          />
          <Pressable
            accessibilityLabel="Envoyer le message"
            accessibilityRole="button"
            disabled={(!draft.trim() && attachments.length === 0) || loading}
            onPress={() => sendMessage()}
            style={[
              styles.sendButton,
              ((!draft.trim() && attachments.length === 0) || loading) && styles.sendButtonDisabled,
            ]}
          >
            <Text style={styles.sendButtonText}>↑</Text>
          </Pressable>
        </View>
        <Text style={styles.footerText}>Propulsé par Gemini · la clé reste sur ton PC</Text>
      </KeyboardAvoidingView>

      <Modal
        animationType="slide"
        onRequestClose={() => setSettingsVisible(false)}
        transparent
        visible={settingsVisible}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.modalContent}>
            <View style={styles.modalHeading}>
              <View>
                <Text style={styles.eyebrow}>SERVEUR PERSONNEL</Text>
                <Text style={styles.modalTitle}>Connexion au PC</Text>
              </View>
              <Pressable onPress={() => setSettingsVisible(false)} style={styles.closeButton}>
                <Text style={styles.closeButtonText}>×</Text>
              </Pressable>
            </View>
            <Text style={styles.modalCopy}>
              Démarre `npm run app` sur ton PC, saisis l’adresse affichée, puis teste la connexion.
              Les comptes se connectent dans une fenêtre sécurisée du navigateur.
            </Text>
            <Text style={styles.fieldLabel}>ADRESSE DU SERVEUR</Text>
            <TextInput
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              onChangeText={setServerUrl}
              placeholder="http://192.168.1.20:4173"
              placeholderTextColor="#727B8E"
              style={styles.field}
              value={serverUrl}
            />
            <View style={styles.modalActions}>
              <Pressable onPress={testConnection} style={styles.secondaryButton}>
                <Text style={styles.secondaryButtonText}>Détecter</Text>
              </Pressable>
              <Pressable onPress={saveSettings} style={styles.primaryButton}>
                <Text style={styles.primaryButtonText}>Enregistrer</Text>
              </Pressable>
            </View>
            {authOptions.providers.includes('google') ? (
              <Pressable disabled={authBusy} onPress={() => startNativeAuth('google')} style={styles.authButton}>
                <Text style={styles.authButtonText}>Continuer avec Google</Text>
              </Pressable>
            ) : null}
            {authOptions.providers.includes('github') ? (
              <Pressable disabled={authBusy} onPress={() => startNativeAuth('github')} style={styles.authButton}>
                <Text style={styles.authButtonText}>Continuer avec GitHub</Text>
              </Pressable>
            ) : null}
            {authOptions.emailAuthEnabled ? (
              <Pressable disabled={authBusy} onPress={() => startNativeAuth()} style={styles.authButton}>
                <Text style={styles.authButtonText}>E-mail · inscription · mot de passe oublié</Text>
              </Pressable>
            ) : null}
            {authOptions.authRequired && accessToken ? (
              <Pressable onPress={signOutNative} style={styles.signOutButton}>
                <Text style={styles.signOutButtonText}>Se déconnecter de ce compte</Text>
              </Pressable>
            ) : null}
            {!authOptions.authRequired ? (
              <>
                <Text style={styles.fieldLabel}>CODE D’ACCÈS DU SERVEUR</Text>
                <TextInput
                  autoCapitalize="none"
                  autoCorrect={false}
                  onChangeText={setAccessToken}
                  placeholder="Code affiché dans le terminal"
                  placeholderTextColor="#727B8E"
                  secureTextEntry
                  style={styles.field}
                  value={accessToken}
                />
              </>
            ) : null}
            {settingsError ? <Text style={styles.settingsError}>{settingsError}</Text> : null}
            <Text style={styles.securityNote}>
              Le jeton de session est conservé dans le stockage sécurisé de l’appareil. Utilise
              HTTPS hors du réseau local et ne publie pas le serveur directement sur Internet.
            </Text>
            </ScrollView>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#090C12', paddingTop: Platform.OS === 'android' ? 34 : 58 },
  header: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 22,
    paddingVertical: 12,
  },
  headerActions: { flexDirection: 'row', gap: 7 },
  brand: { alignItems: 'center', flexDirection: 'row', gap: 11 },
  brandMark: {
    alignItems: 'center',
    backgroundColor: '#B9F36A',
    borderRadius: 12,
    height: 38,
    justifyContent: 'center',
    width: 38,
  },
  brandMarkText: { color: '#10170A', fontSize: 20, fontWeight: '900' },
  brandTitle: { color: '#F3F5F8', fontSize: 13, fontWeight: '800', letterSpacing: 1.5 },
  brandSubtitle: { color: '#727B8E', fontSize: 8, letterSpacing: 1.1, marginTop: 3 },
  settingsButton: {
    borderColor: '#293141',
    borderRadius: 18,
    borderWidth: 1,
    paddingHorizontal: 13,
    paddingVertical: 8,
  },
  settingsButtonText: { color: '#DDE2EA', fontSize: 12, fontWeight: '600' },
  connectionRow: {
    alignItems: 'center',
    borderBottomColor: '#1A202C',
    borderTopColor: '#1A202C',
    borderTopWidth: 1,
    borderBottomWidth: 1,
    flexDirection: 'row',
    gap: 7,
    paddingHorizontal: 24,
    paddingVertical: 11,
  },
  statusDot: { backgroundColor: '#7A8495', borderRadius: 4, height: 7, width: 7 },
  statusOnline: { backgroundColor: '#B9F36A' },
  connectionText: { color: '#9AA3B3', fontSize: 11 },
  privateLabel: { color: '#657083', fontSize: 9, letterSpacing: 1, marginLeft: 'auto' },
  modeRow: { flexDirection: 'row', gap: 7, paddingHorizontal: 20, paddingTop: 10 },
  modeButton: {
    borderColor: '#293141',
    borderRadius: 16,
    borderWidth: 1,
    paddingHorizontal: 11,
    paddingVertical: 7,
  },
  modeButtonActive: { backgroundColor: '#222D19', borderColor: '#708D45' },
  modeButtonText: { color: '#9AA3B3', fontSize: 11 },
  modeButtonTextActive: { color: '#C9F58A' },
  conversation: { flex: 1 },
  conversationContent: { flexGrow: 1, padding: 22, paddingBottom: 28 },
  welcome: { flex: 1, justifyContent: 'center', paddingBottom: 24 },
  eyebrow: { color: '#B9F36A', fontSize: 10, fontWeight: '700', letterSpacing: 2 },
  welcomeTitle: {
    color: '#F3F5F8',
    fontSize: 34,
    fontWeight: '700',
    letterSpacing: -1,
    lineHeight: 40,
    marginTop: 14,
  },
  welcomeCopy: { color: '#98A1B1', fontSize: 14, lineHeight: 22, marginTop: 14, maxWidth: 380 },
  suggestions: { gap: 9, marginTop: 28 },
  suggestion: {
    alignItems: 'center',
    backgroundColor: '#111722',
    borderColor: '#252E3D',
    borderRadius: 14,
    borderWidth: 1,
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 15,
    paddingVertical: 14,
  },
  suggestionText: { color: '#DCE1E9', flex: 1, fontSize: 13 },
  suggestionArrow: { color: '#B9F36A', fontSize: 16, marginLeft: 10 },
  disclaimer: { color: '#677183', fontSize: 10, lineHeight: 16, marginTop: 20 },
  messageRow: { alignItems: 'flex-end', flexDirection: 'row', gap: 8, marginBottom: 16 },
  modelMessageRow: { justifyContent: 'flex-start' },
  userMessageRow: { justifyContent: 'flex-end' },
  messageAvatar: {
    backgroundColor: '#B9F36A',
    borderRadius: 10,
    color: '#10170A',
    fontSize: 12,
    fontWeight: '800',
    overflow: 'hidden',
    paddingHorizontal: 9,
    paddingVertical: 6,
  },
  messageBubble: { borderRadius: 16, maxWidth: '86%', paddingHorizontal: 15, paddingVertical: 12 },
  userBubble: { backgroundColor: '#B9F36A', borderBottomRightRadius: 5 },
  modelBubble: { backgroundColor: '#151B26', borderBottomLeftRadius: 5 },
  messageText: { color: '#E8ECF2', fontSize: 14, lineHeight: 21 },
  userMessageText: { color: '#10170A' },
  loadingText: { color: '#98A1B1', fontSize: 13 },
  chatError: {
    backgroundColor: '#301C20',
    borderRadius: 10,
    color: '#FFB7B7',
    fontSize: 12,
    lineHeight: 18,
    marginBottom: 10,
    padding: 12,
  },
  approvalCard: {
    backgroundColor: '#2A261D',
    borderColor: '#78613B',
    borderRadius: 14,
    borderWidth: 1,
    marginBottom: 14,
    padding: 14,
  },
  approvalHeading: { color: '#F3E4C6', fontSize: 13, fontWeight: '700' },
  approvalLabel: { color: '#CFC4AE', fontSize: 12, lineHeight: 18, marginTop: 7 },
  approvalPreview: {
    backgroundColor: '#1C1A16',
    borderRadius: 8,
    marginTop: 9,
    maxHeight: 180,
  },
  approvalPreviewContent: {
    padding: 9,
  },
  approvalPreviewText: {
    color: '#E1D9CA',
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: 10,
    lineHeight: 15,
  },
  approvalActions: { flexDirection: 'row', gap: 8, marginTop: 12 },
  approvalReject: {
    alignItems: 'center',
    borderColor: '#6A5940',
    borderRadius: 9,
    borderWidth: 1,
    flex: 1,
    paddingVertical: 10,
  },
  approvalRejectText: { color: '#E5D8C0', fontSize: 12, fontWeight: '600' },
  approvalConfirm: {
    alignItems: 'center',
    backgroundColor: '#B9F36A',
    borderRadius: 9,
    flex: 1,
    paddingVertical: 10,
  },
  approvalConfirmText: { color: '#10170A', fontSize: 12, fontWeight: '700' },
  composer: {
    alignItems: 'flex-end',
    backgroundColor: '#141A24',
    borderColor: '#2A3342',
    borderRadius: 18,
    borderWidth: 1,
    flexDirection: 'row',
    marginHorizontal: 16,
    padding: 7,
  },
  input: {
    color: '#F3F5F8',
    flex: 1,
    fontSize: 14,
    maxHeight: 120,
    minHeight: 42,
    paddingHorizontal: 10,
    paddingTop: 11,
  },
  sendButton: {
    alignItems: 'center',
    backgroundColor: '#B9F36A',
    borderRadius: 13,
    height: 42,
    justifyContent: 'center',
    width: 42,
  },
  sendButtonDisabled: { backgroundColor: '#48543C' },
  attachButton: {
    alignItems: 'center',
    borderColor: '#2A3342',
    borderRadius: 13,
    borderWidth: 1,
    height: 42,
    justifyContent: 'center',
    marginRight: 4,
    width: 42,
  },
  attachButtonActive: { backgroundColor: '#222D19', borderColor: '#708D45' },
  attachButtonText: { color: '#DDE2EA', fontSize: 24, lineHeight: 28 },
  attachMenu: {
    backgroundColor: '#141A24',
    borderColor: '#2A3342',
    borderRadius: 14,
    borderWidth: 1,
    marginBottom: 8,
    marginHorizontal: 16,
    paddingVertical: 4,
  },
  attachMenuItem: { paddingHorizontal: 16, paddingVertical: 12 },
  attachMenuText: { color: '#E8ECF2', fontSize: 14 },
  chips: { flexGrow: 0, marginBottom: 8 },
  chipsContent: { gap: 7, paddingHorizontal: 16 },
  chip: {
    alignItems: 'center',
    backgroundColor: '#151B26',
    borderColor: '#2A3342',
    borderRadius: 12,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 7,
    maxWidth: 200,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  chipImage: { borderRadius: 6, height: 28, width: 28 },
  chipIcon: { fontSize: 14 },
  chipName: { color: '#DDE2EA', flexShrink: 1, fontSize: 12 },
  chipRemove: { color: '#9AA3B3', fontSize: 18, lineHeight: 20, paddingHorizontal: 2 },
  messageFiles: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 6 },
  messageImage: { borderRadius: 10, height: 120, width: 120 },
  messageFileName: { color: '#10170A', fontSize: 12 },
  sendButtonText: { color: '#10170A', fontSize: 24, fontWeight: '700', lineHeight: 28 },
  footerText: { color: '#606A7B', fontSize: 10, paddingBottom: 8, paddingTop: 9, textAlign: 'center' },
  modalBackdrop: {
    backgroundColor: 'rgba(0,0,0,0.72)',
    flex: 1,
    justifyContent: 'flex-end',
  },
  modalCard: {
    backgroundColor: '#111722',
    borderColor: '#2A3342',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderWidth: 1,
    maxHeight: '92%',
    padding: 22,
    paddingBottom: 34,
  },
  modalContent: { paddingBottom: 12 },
  modalHeading: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  modalTitle: { color: '#F3F5F8', fontSize: 22, fontWeight: '700', marginTop: 7 },
  closeButton: {
    alignItems: 'center',
    backgroundColor: '#202837',
    borderRadius: 18,
    height: 36,
    justifyContent: 'center',
    width: 36,
  },
  closeButtonText: { color: '#DDE2EA', fontSize: 24, lineHeight: 28 },
  modalCopy: { color: '#98A1B1', fontSize: 13, lineHeight: 20, marginBottom: 20, marginTop: 12 },
  fieldLabel: { color: '#8993A4', fontSize: 9, fontWeight: '700', letterSpacing: 1.4, marginBottom: 8, marginTop: 12 },
  field: {
    backgroundColor: '#090C12',
    borderColor: '#2A3342',
    borderRadius: 12,
    borderWidth: 1,
    color: '#F3F5F8',
    fontSize: 14,
    paddingHorizontal: 13,
    paddingVertical: 13,
  },
  settingsError: { color: '#FFB7B7', fontSize: 12, lineHeight: 18, marginTop: 12 },
  modalActions: { flexDirection: 'row', gap: 10, marginTop: 20 },
  secondaryButton: {
    alignItems: 'center',
    borderColor: '#394354',
    borderRadius: 12,
    borderWidth: 1,
    flex: 1,
    justifyContent: 'center',
    paddingVertical: 13,
  },
  secondaryButtonText: { color: '#DDE2EA', fontSize: 13, fontWeight: '600' },
  primaryButton: {
    alignItems: 'center',
    backgroundColor: '#B9F36A',
    borderRadius: 12,
    flex: 1,
    justifyContent: 'center',
    paddingVertical: 13,
  },
  primaryButtonText: { color: '#10170A', fontSize: 13, fontWeight: '700' },
  authButton: {
    alignItems: 'center',
    backgroundColor: '#18202D',
    borderColor: '#394354',
    borderRadius: 12,
    borderWidth: 1,
    marginTop: 10,
    paddingVertical: 13,
  },
  authButtonText: { color: '#E8ECF2', fontSize: 13, fontWeight: '600' },
  signOutButton: { alignItems: 'center', marginTop: 12, paddingVertical: 9 },
  signOutButtonText: { color: '#FFB7B7', fontSize: 12 },
  securityNote: { color: '#6E7889', fontSize: 10, lineHeight: 16, marginTop: 16 },
});
