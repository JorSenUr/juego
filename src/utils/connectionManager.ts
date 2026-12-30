// Gestor de conexiones WiFi Hotspot + WebSocket para modo multijugador

import TcpSocket from 'react-native-tcp-socket';
import { Platform } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { persistReconnectionState, clearReconnectionState } from '../data/storage';

interface ReconnectionData {
  wasConnected: boolean;
  role: 'server' | 'client' | 'none';
  serverIp: string;
  playerName: string;
  gameState: 'waiting' | 'playing' | 'scoring';
  currentGameConfig: any | null;
  currentRoundLetter: string;
  currentRoundListName: string;
  currentRoundListId: number;
  currentRoundVersionId: string;
  expectedPlayers: string[];
}


export type GameEvent = 
  | {
      type: 'PLAYER_JOINED';
      data: {
        playerName: string;
      };
    }
  | {
      type: 'PLAYERS_LIST_UPDATE';
      data: {
        players: string[];
      };
    }
  | {
      type: 'PLAYER_LEFT';
      data: {
        playerName: string;
      };
    }
  | {
      // Aviso explícito "me voy" del esclavo antes de cerrar su socket (spec §10.4):
      // el maestro reacciona al instante en vez de depender del 'close' del socket
      type: 'PLAYER_LEAVING';
      data: {
        playerName: string;
      };
    }
  | {                           
      type: 'GAME_START'; 
      data: {
        paperMode: boolean;
        warningEnabled: boolean;
        warningSeconds: number;
        showTimer: boolean;
        endGameAlertEnabled: boolean;
        endGameAlertTitle: string;
      };
    }
  | {
      type: 'ROUND_START';
      data: {
        letter: string;
        listId: number;
        versionId: string;
        listName: string;
        categories?: string[];
        timerDuration: number;
        timestamp: number;
      };
    }
  | {
      type: 'RETURN_TO_WAITING';
      data: {};
    }
  | {
      type: 'GAME_FINALIZE';
      data: {};
    }   
  | {
      type: 'TIMER_END';
      data: {};
    }
  | { type: 'ROUND_ABANDONED';
      data: {}
    }
  | {
      type: 'SCORE_SUBMIT';
      data: {
        playerName: string;
        score: number;
        answers: string[];
      };
    }
  | {
      type: 'ALL_SCORES';
      data: {
        scores: Array<{
          playerName: string;
          score: number;
          answers: string[];
        }>;
        letter: string;
        listName: string;
        listId: number;
        versionId: string;
      };
    }
  | {
      type: 'SCORE_ACK';
      data: {
        playerName: string;
      };
    }
  | {
      type: 'HEARTBEAT_PING';
      data: {
        timestamp: number;
      };
    }
  | {
      type: 'HEARTBEAT_PONG';
      data: {
        playerName: string;
        timestamp: number;
      };
    
    }
  | {
    type: 'REQUEST_SYNC';
    data: {
      playerName: string;
    };
    }
    | {
      type: 'SYNC_RESPONSE';
      data: {
        gameState: 'waiting' | 'playing' | 'scoring';
        connectedPlayers: string[];
        currentGameConfig: any;
      };
    }
  | {
    type: 'SERVER_GOING_AWAY';
      data: {};
    }
  | {
      type: 'SHOW_RECONNECTION_MODAL';
      data: {};
    }
  | {
      // El maestro rechaza la entrada (p. ej. nombre ya en uso en la partida)
      type: 'JOIN_REJECTED';
      data: { reason: 'NAME_TAKEN' };
    }
  | {
      // Evento local del esclavo: el socket se cerró sin haberlo pedido y sin ronda en curso
      type: 'CONNECTION_LOST';
      data: {};
    };

type EventCallback = (event: GameEvent) => void;

const SERVER_PORT = 8765;

class ConnectionManager {
  private isServer: boolean = false;
  private server: any = null;
  private clients: Map<string, any> = new Map(); // playerName -> socket
  private clientSocket: any = null;
  private gameState: 'waiting' | 'playing' | 'scoring' = 'waiting';
  private pendingReconnections: string[] = [];
  private connectedPlayers: string[] = [];
  private submittedScores: Map<string, { score: number; answers: string[] }> = new Map();
  private eventCallbacks: EventCallback[] = [];
  private myName: string = '';
  private serverIp: string = '';
  private heartbeatInterval: NodeJS.Timeout | null = null;
  private lastHeartbeatReceived: Map<string, number> = new Map();
  private readonly HEARTBEAT_INTERVAL = 10000; // 10 segundos
  // 90 s (spec §10.2): tolerante con apps en background legítimo; las salidas voluntarias
  // ya no dependen de este timeout porque el esclavo avisa con PLAYER_LEAVING
  private readonly HEARTBEAT_TIMEOUT = 90000;
  // Watchdog del esclavo (spec §10.2 / bug 3.8): si el maestro deja de enviar PINGs,
  // dar la conexión por perdida sin esperar al 'close' del socket
  private readonly CLIENT_PING_TIMEOUT = 35000;
  private clientWatchdog: NodeJS.Timeout | null = null;
  private lastPingReceived: number = 0;
  // Timeout de recogida de puntuaciones (spec §10.3): la ronda no se cuelga
  // si un participante nunca envía su puntuación
  private readonly SCORE_COLLECTION_TIMEOUT = 180000; // 3 min desde la primera puntuación
  private scoreTimeout: NodeJS.Timeout | null = null;
  // Jugadores que participan en la ronda en curso (fijado en startRound). Es la lista
  // contra la que se comprueba si están todas las puntuaciones — los reconectados a
  // mitad de ronda (pendingReconnections) no bloquean el ALL_SCORES (bug 3.2)
  private roundParticipants: string[] = [];
  private scoreAlreadySubmitted: boolean = false;
  private expectedPlayersAfterReconnect: string[] = [];
  private isReconnecting: boolean = false;
  private currentGameConfig: {
    paperMode: boolean;
    warningEnabled: boolean;
    warningSeconds: number;
    showTimer: boolean;
    endGameAlertEnabled: boolean;
    endGameAlertTitle: string;
  } | null = null;

  private reconnectionData: ReconnectionData = {
    wasConnected: false,
    role: 'none',
    serverIp: '',
    playerName: '',
    gameState: 'waiting',
    currentGameConfig: null,
    currentRoundLetter: '',
    currentRoundListName: '',
    currentRoundListId: 0,
    currentRoundVersionId: '',
    expectedPlayers: []
  };
  private currentRoundLetter: string = '';
  private currentRoundListName: string = '';
  private currentRoundListId: number = 0;
  private currentRoundVersionId: string = '';




  // ========== OBTENER IP LOCAL ==========
  private async getLocalIpAddress(): Promise<string> {
    try {
      const state = await NetInfo.fetch();
      
      // Buscar IP local en los detalles de la conexión
      if (state.details && typeof state.details === 'object') {
        const details = state.details as any;
        if (details.ipAddress) {
          return details.ipAddress;
        }
      }
      
      // Fallback: IP común de hotspot Android
      return '192.168.43.1';
    } catch (error) {
      console.error('Error obteniendo IP:', error);
      return '192.168.43.1';
    }
  }

  // ========== SERVIDOR (MAESTRO) ==========
  async startServer(playerName: string): Promise<boolean> {
    try {
      // Limpiar sockets zombies de conexión anterior
      this.clients.forEach((socket) => {
        try { 
          socket.destroy(); 
        } catch(e) {
          // Ignorar errores al cerrar sockets zombies
        }
      });
      this.clients.clear();

      // Cerrar un servidor anterior que siguiera escuchando: un segundo listen en el mismo
      // puerto falla en silencio y deja el viejo huérfano
      if (this.server) {
        try { this.server.close(); } catch (e) {}
        this.server = null;
      }
      // Restos de una partida anterior: con currentGameConfig sin limpiar, quien entrara
      // al lobby nuevo se trataba como reconexión y recibía GAME_START al instante
      this.currentGameConfig = null;
      this.pendingReconnections = [];
      this.expectedPlayersAfterReconnect = [];
      this.roundParticipants = [];
      this.submittedScores.clear();
      this.clearScoreTimeout();

      this.isServer = true;
      this.myName = playerName;
      this.gameState = 'waiting';
      this.connectedPlayers = [playerName];
      
      // Obtener IP del servidor
      this.serverIp = await this.getLocalIpAddress();

      // Crear servidor TCP
      this.server = TcpSocket.createServer((socket: any) => {
        console.log('✅ Cliente conectado desde:', socket.address());
        
  let buffer = '';
  socket.on('data', (data: any) => {
    try {
      buffer += data.toString('utf8');
      const messages = buffer.split('\n');
      buffer = messages.pop() || ''; // Guardar mensaje incompleto
      
      messages.forEach(message => {
        if (message.trim()) {
          const event: GameEvent = JSON.parse(message);
          
          // Si es PLAYER_JOINED, guardar el socket con el nombre del jugador
          if (event.type === 'PLAYER_JOINED') {
            console.log(`📩 CM1 Evento procesado por ${this.myName}: ${event.type}`);
            const playerName = event.data.playerName;
            
            // ⚠️ Limpiar socket viejo ANTES de guardar el nuevo
            const existingSocket = this.clients.get(playerName);

            // Nombre repetido: el del propio maestro, o en el lobby el de otro jugador cuyo
            // socket sigue vivo (responde a los latidos). Se rechaza con aviso; antes el
            // segundo expulsaba en silencio al primero o no aparecía en la lista.
            const sameAsMaster = playerName === this.myName;
            const liveDuplicateInLobby = this.currentGameConfig === null
              && !!existingSocket && existingSocket !== socket
              && (Date.now() - (this.lastHeartbeatReceived.get(playerName) || 0)) < 15000;
            if (sameAsMaster || liveDuplicateInLobby) {
              console.log(`⛔ Entrada rechazada: el nombre "${playerName}" ya está en uso`);
              try {
                socket.write(JSON.stringify({ type: 'JOIN_REJECTED', data: { reason: 'NAME_TAKEN' } }) + '\n');
              } catch (e) {}
              setTimeout(() => { try { socket.destroy(); } catch (e) {} }, 300);
              return;
            }

            if (existingSocket && existingSocket !== socket) {
              console.log(`🔄 Cerrando socket antiguo de ${playerName}`);
              existingSocket.destroy();
            }
            
            // Guardar el NUEVO socket
            this.clients.set(playerName, socket);
            
            // Ahora sí, manejar la lógica (el socket ya está guardado)
            this.handlePlayerJoined(playerName);
          }
          
          this.handleReceivedEvent(event);
          this.eventCallbacks.forEach(callback => callback(event));
        }
      });
    } catch (error) {
      console.error('❌ Error procesando mensaje:', error);
    }
  });
        
        socket.on('error', (error: any) => {
          console.error('❌ Error en socket:', error);
        });
        
        socket.on('close', () => {
          console.log('🔌 Cliente desconectado');
          // Buscar y eliminar el cliente
          for (const [playerName, clientSocket] of this.clients.entries()) {
            if (clientSocket === socket) {
              this.handlePlayerLeft(playerName);
              this.clients.delete(playerName);
              break;
            }
          }
        });
      });

      this.server.listen({ port: SERVER_PORT, host: '0.0.0.0' });
      this.startHeartbeat();
      return true;
    } catch (error) {
      console.error('❌ Error al iniciar servidor:', error);
      return false;
    }
  }

  // ========== CLIENTE (ESCLAVO) ==========

  async connectToDevice(serverIp: string, playerName: string): Promise<boolean> {
    return new Promise((resolve) => {
      let resolved = false;
      let destroyOldSocket = () => {};

      const timeout = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          console.log('⏱️ Timeout: No se pudo conectar en 5 segundos');
          // Cerrar socket anterior si existe (remover listeners para evitar triggers fantasma)
        if (this.clientSocket) {
          this.clientSocket.removeAllListeners();
          this.clientSocket.destroy();
          this.clientSocket = null;
        }
          destroyOldSocket();
          resolve(false);
        }
      }, 5000);
      
      try {
        this.isServer = false;
        this.myName = playerName;
        this.serverIp = serverIp;

        // Cerrar el socket anterior si lo hubiera (reconexión con el viejo aún abierto):
        // sin esto quedaban dos conexiones y el cierre de la vieja disparaba otra reconexión
        // Se le quitan los listeners ya, pero se destruye DESPUÉS de anunciar el nuevo: si
        // el maestro viera cerrarse el viejo antes del PLAYER_JOINED, lo tomaría por abandono
        const oldSocket = this.clientSocket;
        if (oldSocket) {
          this.clientSocket = null;
          try { oldSocket.removeAllListeners(); } catch (e) {}
        }
        destroyOldSocket = () => {
          if (oldSocket) {
            try { oldSocket.destroy(); } catch (e) {}
          }
        };

        this.clientSocket = TcpSocket.createConnection(
          {
            port: SERVER_PORT,
            host: serverIp,
          },
          () => {
            if (!resolved) {
              resolved = true;
              clearTimeout(timeout);
              console.log('✅ Conectado al servidor');
              
              this.sendEvent({
                type: 'PLAYER_JOINED',
                data: { playerName }
              });
              // El maestro ya sabe del socket nuevo y sustituye él mismo el anterior
              setTimeout(destroyOldSocket, 500);

              // Listener permanente de error (solo después de conectar)
              this.clientSocket.on('error', (error: any) => {
                if (!this.isReconnecting) {
                  console.error('❌ Error en conexión establecida:', error);
                }
              });

              // Vigilar los PINGs del maestro (spec §10.2 / bug 3.8)
              this.startClientWatchdog();

              resolve(true);
            }
          }
        );

        // Listener temporal de error (para capturar ECONNREFUSED inicial)
        this.clientSocket.once('error', (error: any) => {
          if (!resolved) {
            resolved = true;
            clearTimeout(timeout);
            // Solo loguear si NO estamos en proceso de reconexión (error inesperado)
            if (!this.isReconnecting) {
              console.error('❌ Error en conexión:', error);
            }
            if (this.clientSocket) {
              this.clientSocket.destroy();
              this.clientSocket = null;
            }
            destroyOldSocket();
            resolve(false);
          }
        });

        // Listeners permanentes de datos
        let buffer = '';
        this.clientSocket.on('data', (data: any) => {
          try {
            buffer += data.toString('utf8');
            const messages = buffer.split('\n');
            buffer = messages.pop() || '';
            
            messages.forEach(message => {
              if (message.trim()) {
                const event: GameEvent = JSON.parse(message);
                if (event.type!='HEARTBEAT_PING'){
                  console.log(`📩 CM2 Evento procesado por ${playerName}: ${event.type}`);
                }
                this.handleReceivedEvent(event);
                this.eventCallbacks.forEach(callback => callback(event));
              }
            });
          } catch (error) {
            console.error('❌ Error procesando mensaje:', error);
          }
        });

        const thisSocket = this.clientSocket;
        this.clientSocket.on('close', () => {
          // Cierre de un socket que ya no es el vigente (desconexión pedida, sustituido por
          // una reconexión o intento fallido): no es una pérdida de conexión
          if (this.clientSocket !== thisSocket) {
            return;
          }
          console.log('🔌 Desconectado del servidor');
          this.stopClientWatchdog(); // evitar que el watchdog dispare sobre un socket ya cerrado

          // NO disparar reconexión si ya hay una en curso
          if (this.isReconnecting) {
            console.log('⚠️ Reconexión ya en curso, ignorando close...');
            return;
          }

          // Intentar reconexión automática si había partida en curso
          if (this.gameState !== 'waiting') {
            console.log('🔄 Conexión perdida durante partida, intentando reconectar...');
            this.attemptAutoReconnect();
          } else {
            // Sin ronda en curso (lobby o entre rondas): avisar a la interfaz. Antes el
            // esclavo se quedaba viendo «conectado» con el maestro ya desaparecido.
            this.clientSocket = null;
            this.eventCallbacks.forEach(callback => callback({ type: 'CONNECTION_LOST', data: {} }));
          }
        });
        
      } catch (error) {
        if (!resolved) {
          resolved = true;
          clearTimeout(timeout);
          console.error('❌ Error al crear socket:', error);
          resolve(false);
        }
      }
    });
  }

  // ========== MANEJO DE EVENTOS ==========
  private handleReceivedEvent(event: GameEvent) {
    // ========== HEARTBEAT (FUNCIONA PARA AMBOS) ==========
    // Responder a heartbeat ping (ESCLAVO)
    if (event.type === 'HEARTBEAT_PING' && !this.isServer) {
      this.sendEvent({
        type: 'HEARTBEAT_PONG',
        data: {
          playerName: this.myName,
          timestamp: Date.now()
        }
      });
    }
    
    // Procesar heartbeat pong (MASTER)
    if (event.type === 'HEARTBEAT_PONG' && this.isServer) {
      this.lastHeartbeatReceived.set(event.data.playerName, Date.now());
    }
    
    // Registrar el latido del maestro (ESCLAVO) — alimenta el watchdog del cliente
    if (event.type === 'HEARTBEAT_PING' && !this.isServer) {
      this.lastPingReceived = Date.now();
    }

    // ========== EVENTOS DEL MASTER ==========
    if (this.isServer) {
      switch (event.type) {
        case 'PLAYER_LEAVING': {
          // El esclavo avisa de que se va (spec §10.4): reaccionar al instante
          const leavingName = event.data.playerName;
          console.log(`👋 ${leavingName} avisa de que abandona la partida`);
          const leavingSocket = this.clients.get(leavingName);
          if (leavingSocket) {
            try { leavingSocket.destroy(); } catch (e) {}
            this.clients.delete(leavingName); // así el 'close' posterior no duplica el PLAYER_LEFT
          }
          this.handlePlayerLeft(leavingName);
          break;
        }
        case 'REQUEST_SYNC':
          // Un esclavo solicita sincronización después de reconectarse
          console.log('📡 Solicitud de sincronización de:', event.data.playerName);
          this.sendEvent({
            type: 'SYNC_RESPONSE',
            data: {
              gameState: this.gameState,
              connectedPlayers: this.connectedPlayers,
              currentGameConfig: this.currentGameConfig
            }
          });
          break;
        case 'SCORE_SUBMIT':
          this.handleScoreSubmit(event.data);
          break;
      }
    }

    // ========== EVENTOS DEL ESCLAVO ==========
    if (!this.isServer) {
      switch (event.type) {
        case 'SYNC_RESPONSE':
          // Recibimos sincronización del maestro
          console.log('📡 Sincronización recibida:', event.data);
          this.gameState = event.data.gameState;
          this.connectedPlayers = event.data.connectedPlayers;
          this.currentGameConfig = event.data.currentGameConfig;
          console.log('✅ Estado sincronizado correctamente');
          break;

        case 'PLAYERS_LIST_UPDATE':
          this.connectedPlayers = event.data.players;
          break;
          
        case 'GAME_START':
          // Solo recibe configuración, no cambia gameState
          break;
          
        case 'ROUND_START':
          this.gameState = 'playing';
          this.scoreAlreadySubmitted = false; // Resetear para nueva ronda
          break;
          
        case 'TIMER_END':
          this.gameState = 'scoring';
          break;
          
        case 'ALL_SCORES':
          this.gameState = 'waiting';
          break;

        case 'ROUND_ABANDONED':
          this.gameState = 'waiting';
          break;

        case 'JOIN_REJECTED':
          // El maestro no nos admite: cerrar sin tratarlo como pérdida de conexión
          this.stopClientWatchdog();
          if (this.clientSocket) {
            const rejected = this.clientSocket;
            this.clientSocket = null;
            try { rejected.destroy(); } catch (e) {}
          }
          break;

        case 'GAME_FINALIZE':
          // El listener global manejará la lógica
          break;

        case 'SERVER_GOING_AWAY':
          console.log('📢 Servidor notificó que se va...');
          this.stopClientWatchdog(); // el maestro se va a propósito: no es un timeout

          // Marcar reconexión antes de cerrar socket (evita que on('close') dispare otro)
          const wasPlaying = this.gameState === 'playing';
          if (wasPlaying) {
            this.isReconnecting = true;
          }

          // Cerrar socket actual
          if (this.clientSocket) {
            try {
              this.clientSocket.destroy();
            } catch (e) {}
            this.clientSocket = null;
          }
          
          if (wasPlaying) {
            // En playing: reintentos automáticos cada 4s
            console.log('🔄 Estado playing: iniciando reintentos automáticos...');
            setTimeout(() => {
              this.isReconnecting = false; // Permitir que attemptAutoReconnect tome el control
              this.attemptAutoReconnect();
            }, 4000);
          } else {
            // En waiting/scoring: mostrar modal inmediatamente
            console.log('📋 Estado no-playing: mostrando modal de reconexión...');
            this.showReconnectionModal();
          }
          break;
      }
    }
  }

  private handlePlayerJoined(playerName: string) {
      // Quitar de expectedPlayersAfterReconnect si estaba ahí
      const expectedIndex = this.expectedPlayersAfterReconnect.indexOf(playerName);
      if (expectedIndex > -1) {
        this.expectedPlayersAfterReconnect.splice(expectedIndex, 1);
        console.log(`✅ ${playerName} reconectó (era esperado). Quedan esperando: ${this.expectedPlayersAfterReconnect.length}`);
      }

      // Si NO hay partida iniciada (no se ha enviado GAME_START)
      if (this.currentGameConfig === null) {
        if (!this.connectedPlayers.includes(playerName)) {
          this.connectedPlayers.push(playerName);
          this.lastHeartbeatReceived.set(playerName, Date.now());
          this.broadcastPlayersList();
          console.log('✅ Jugador añadido:', playerName);
        }
      } else {
        // Ya hay partida iniciada (se envió GAME_START) → reconexión
        
        // Añadir a connectedPlayers si no está
        if (!this.connectedPlayers.includes(playerName)) {
          this.connectedPlayers.push(playerName);
        }
        
        // Añadir a pendingReconnections si no está
        if (!this.pendingReconnections.includes(playerName)) {
          this.pendingReconnections.push(playerName);
        }
        
        this.lastHeartbeatReceived.set(playerName, Date.now());
        this.broadcastPlayersList();
        console.log('⏳ Reconexión pendiente:', playerName);
        
        // SOLO reenviar GAME_START si estamos en waiting
        // Si estamos en playing/scoring, esperar a la próxima ronda
        if (this.gameState === 'waiting') {
          this.sendEventToPlayer(playerName, {
            type: 'GAME_START',
            data: this.currentGameConfig
          });
          console.log(`📤 GAME_START reenviado a ${playerName} (maestro en waiting)`);
        } else {
          console.log(`⏸️ ${playerName} esperará hasta la próxima ronda (maestro en ${this.gameState})`);
        }
      }
  }

  private handlePlayerLeft(playerName: string) {
    // Un jugador "pending" (reconectado a mitad de partida, esperando la próxima ronda)
    // está en AMBAS listas; uno activo, solo en connectedPlayers.
    const index = this.connectedPlayers.indexOf(playerName);
    const pendingIndex = this.pendingReconnections.indexOf(playerName);
    const wasActive = index > -1 && pendingIndex === -1;

    if (index > -1) {
      this.connectedPlayers.splice(index, 1);
    }
    if (pendingIndex > -1) {
      this.pendingReconnections.splice(pendingIndex, 1);
      console.log(`🧹 ${playerName} eliminado de reconexiones pendientes`);
    }

    // Sacar de los participantes de la ronda en curso; si era el último que faltaba
    // por puntuar, cerrar la ronda para no dejarla colgada (spec §10.3)
    const rpIndex = this.roundParticipants.indexOf(playerName);
    if (rpIndex > -1) {
      this.roundParticipants.splice(rpIndex, 1);
      if (this.isServer && this.gameState === 'scoring') {
        const remaining = this.roundParticipants.filter(p => !this.submittedScores.has(p));
        if (remaining.length === 0 && this.submittedScores.size > 0) {
          console.log('🏁 El jugador que faltaba se fue: cerrando ronda con lo recibido');
          this.sendAllScores();
        }
      }
    }

    if (index > -1 || pendingIndex > -1) {
      this.broadcastPlayersList();

      // Solo avisar (Alert en el maestro) si el jugador estaba realmente en la partida;
      // los que solo esperaban reconexión no generan aviso (bug 6)
      if (wasActive) {
        const event = {
          type: 'PLAYER_LEFT' as const,
          data: { playerName }
        };
        this.sendEvent(event);
        this.eventCallbacks.forEach(callback => callback(event));
      } else {
        console.log(`🤫 ${playerName} solo esperaba reconexión: sin aviso de abandono`);
      }
    }
  }

  private handleScoreSubmit(data: { playerName: string; score: number; answers: string[] }) {
    // Puntuación fuera de fase (llegó con la ronda ya cerrada, p. ej. retraso de red):
    // ignorar — aceptarla dispararía un ALL_SCORES espurio de una sola puntuación
    if (this.gameState !== 'scoring') {
      console.log(`⏭️ SCORE_SUBMIT de ${data.playerName} ignorado: gameState=${this.gameState}`);
      return;
    }

    this.submittedScores.set(data.playerName, {
      score: data.score,
      answers: data.answers
    });
    
    // Solo enviar ACK si NO es el propio maestro
    if (data.playerName !== this.myName) {
      this.sendEventToPlayer(data.playerName, {
        type: 'SCORE_ACK',
        data: { playerName: data.playerName }
      });
    }
    
    console.log('✅ Puntuación recibida de:', data.playerName);

    // Se espera la puntuación de los PARTICIPANTES de la ronda (fijados en startRound),
    // no de todos los conectados: los reconectados a mitad (pending) no jugaron esta
    // ronda y no deben bloquear el ALL_SCORES (bug 3.2). Fallback por si no hay lista
    // (p. ej. maestro restaurado a mitad de ronda): conectados menos pendientes.
    const expected = this.roundParticipants.length > 0
      ? this.roundParticipants
      : this.connectedPlayers.filter(p => !this.pendingReconnections.includes(p));
    const remaining = expected.filter(p => !this.submittedScores.has(p));

    console.log(`📊 Puntuaciones: ${this.submittedScores.size}; faltan: ${remaining.join(', ') || '(ninguna)'}`);

    if (remaining.length === 0) {
      this.sendAllScores();
    } else if (!this.scoreTimeout) {
      // Primera puntuación sin estar completos: armar el timeout de recogida (spec §10.3)
      this.scoreTimeout = setTimeout(() => {
        this.scoreTimeout = null;
        if (this.gameState === 'scoring' && this.submittedScores.size > 0) {
          console.log('⏰ Timeout de puntuaciones: cerrando la ronda con lo recibido');
          this.sendAllScores();
        }
      }, this.SCORE_COLLECTION_TIMEOUT);
    }
  }

  private clearScoreTimeout() {
    if (this.scoreTimeout) {
      clearTimeout(this.scoreTimeout);
      this.scoreTimeout = null;
    }
  }

  private sendAllScores() {
    this.clearScoreTimeout();

    // Participantes que nunca llegaron a puntuar (timeout o cierre forzado): 0 puntos,
    // así la ronda queda completa y las tablas no cojean (spec §10.3)
    this.roundParticipants.forEach(name => {
      if (!this.submittedScores.has(name)) {
        this.submittedScores.set(name, { score: 0, answers: [] });
        console.log(`0️⃣ ${name} no envió puntuación: registrado con 0 puntos`);
      }
    });

    const scores = Array.from(this.submittedScores.entries()).map(([playerName, data]) => ({
      playerName,
      score: data.score,
      answers: data.answers
    }));
    
    const event = {
      type: 'ALL_SCORES' as const,
      data: { 
        scores,
        letter: this.currentRoundLetter,
        listName: this.currentRoundListName,
        listId: this.currentRoundListId,
        versionId: this.currentRoundVersionId
      }
    };
    
    this.sendEvent(event);
    this.eventCallbacks.forEach(callback => callback(event));

    this.submittedScores.clear();
    this.roundParticipants = [];
    this.gameState = 'waiting';
    this.processPendingReconnections();

    console.log('✅ Todas las puntuaciones enviadas');
  }

  private processPendingReconnections() {
    if (this.pendingReconnections.length > 0) {
      console.log('✅ Procesando reconexiones pendientes:', this.pendingReconnections);
      
      this.pendingReconnections.forEach(playerName => {
        // Añadir a connectedPlayers si no está ya
        if (!this.connectedPlayers.includes(playerName)) {
          this.connectedPlayers.push(playerName);
        }
        
        // Enviar GAME_START ahora que estamos en waiting
        this.sendEventToPlayer(playerName, {
          type: 'GAME_START',
          data: this.currentGameConfig!
        });
        console.log(`📤 GAME_START enviado a ${playerName} (maestro volvió a waiting)`);
      });
      
      this.pendingReconnections = [];
      this.broadcastPlayersList();
    }
  }

  // ========== ENVÍO DE MENSAJES ==========
  sendEvent(event: GameEvent) {
    const message = JSON.stringify(event) + '\n';
    
    if (this.isServer) {
      // Enviar a todos los clientes conectados
      this.clients.forEach((socket, playerName) => {
        try {
          socket.write(message);
          if (event.type!='HEARTBEAT_PING'){
            console.log(`📤 CM1 Evento enviado: ${event.type} a ${playerName}`);
          }
        } catch (error) {
          console.error('❌ Error al enviar a', playerName, error);
        }
      });
    } else {
      // Enviar al servidor
      if (this.clientSocket) {
        try {
          this.clientSocket.write(message);
          if (event.type!='HEARTBEAT_PONG'){
            console.log(`📤 CM2 Evento enviado al servidor por ${this.myName}: ${event.type}`);
          }
        } catch (error) {
          console.error(`❌ Error al enviar: ${error}`);
        }
      }
    }
  }

  private sendEventToPlayer(playerName: string, event: GameEvent) {
    const socket = this.clients.get(playerName);
    if (socket) {
      const message = JSON.stringify(event) + '\n';
      socket.write(message);
      //console.log(`📤 CM3 Evento (in sendEventToPlayer) enviado a ${playerName}: ${event.type}`);
    } else {
      console.error(`❌ sendEventToPlayer: No hay socket para ${playerName}`);
      console.log(`🔍 currentGameConfig:`, this.currentGameConfig);
      console.log(`📋 Sockets disponibles:`, Array.from(this.clients.keys()));
    }
  }

  private broadcastPlayersList() {
    this.sendEvent({
      type: 'PLAYERS_LIST_UPDATE',
      data: { players: this.connectedPlayers }
    });
    
  }

  // ========== FUNCIONES PÚBLICAS ==========
  updateGameState(state: 'waiting' | 'playing' | 'scoring') {
    this.gameState = state;
    console.log(`🎮 ConnectionManager gameState actualizado a: ${state}`);
  }

  startGame(gameConfig: {
    paperMode: boolean;
    warningEnabled: boolean;
    warningSeconds: number;
    showTimer: boolean;
    endGameAlertEnabled: boolean;
    endGameAlertTitle: string;
  }) {
    if (this.isServer) {
      this.currentGameConfig = gameConfig;
      this.sendEvent({
        type: 'GAME_START',
        data: gameConfig
      });
    }
  }
    
  startRound(data: {
    letter: string;
    listId: number;
    versionId: string;
    listName: string;
    categories: string[];
    timerDuration: number;
  }) {
    this.gameState = 'playing';
    
    // Guardar datos de la ronda actual
    this.currentRoundLetter = data.letter;
    this.currentRoundListName = data.listName;
    this.currentRoundListId = data.listId;
    this.currentRoundVersionId = data.versionId;
    // Resetear flag de puntuación para nueva ronda
    this.scoreAlreadySubmitted = false;
    // Limpiar jugadores esperados de reconexión anterior
    this.expectedPlayersAfterReconnect = [];
    
    // Enviar GAME_START a jugadores que estaban esperando reconexión
    if (this.pendingReconnections.length > 0) {
      console.log(`📤 Enviando GAME_START a jugadores reconectados: ${this.pendingReconnections.join(', ')}`);
      this.pendingReconnections.forEach(playerName => {
        this.sendEventToPlayer(playerName, {
          type: 'GAME_START',
          data: this.currentGameConfig!
        });
      });
      this.pendingReconnections = [];
    }

    // Fijar los participantes de ESTA ronda (los pending ya se promovieron arriba)
    // y limpiar restos de la ronda anterior (spec §10.3)
    this.roundParticipants = [...this.connectedPlayers];
    this.submittedScores.clear();
    this.clearScoreTimeout();
    console.log(`🎯 Participantes de la ronda: ${this.roundParticipants.join(', ')}`);

    this.sendEvent({
      type: 'ROUND_START',
      data: {
        ...data,
        timestamp: Date.now()
      }
    });
  }

  endTimer() {
    if (this.isServer) {
      this.gameState = 'scoring';
      this.sendEvent({
        type: 'TIMER_END',
        data: {}
      });
    }
  }

  submitScore(playerName: string, score: number, answers: string[]) {
    // Evitar envío duplicado
    if (this.scoreAlreadySubmitted) {
      console.log('⚠️ Puntuación ya enviada, ignorando duplicado');
      return;
    }
    this.scoreAlreadySubmitted = true;
    
    if (this.isServer) {
      this.handleScoreSubmit({ playerName, score, answers });
    } else {
      this.sendEvent({
        type: 'SCORE_SUBMIT',
        data: { playerName, score, answers }
      });
    }
  }

  // El maestro abandona la ronda en curso: vuelta a waiting en ambos lados, sin puntuar
  abandonRound(): void {
    if (!this.isServer) return;
    this.gameState = 'waiting';
    this.roundParticipants = [];
    this.submittedScores.clear();
    this.clearScoreTimeout();
    this.sendEvent({ type: 'ROUND_ABANDONED', data: {} });
    this.processPendingReconnections();
  }

  forceAllScores(): void {
    if (this.isServer && this.submittedScores.size > 0) {
      console.log('⚠️ Forzando envío de puntuaciones con jugadores faltantes');
      this.sendAllScores();
    }
  }

  notifyServerGoingAway() {
    if (this.isServer) {
      console.log('📢 Notificando a esclavos que el servidor se va...');
      this.sendEvent({
        type: 'SERVER_GOING_AWAY',
        data: {}
      });
    }
  }

  closeServerForBackground() {
    if (this.isServer && this.server) {
      console.log('🛑 Cerrando servidor para background...');
      
      // Cerrar todos los sockets de clientes
      this.clients.forEach((socket, playerName) => {
        try {
          socket.destroy();
        } catch (e) {}
      });
      this.clients.clear();
      
      // Cerrar servidor
      try {
        this.server.close();
      } catch (e) {}
      this.server = null;
      
      // Detener heartbeat
      this.stopHeartbeat();
      
      console.log('✅ Servidor cerrado para background');
    }
  }

  async manualReconnect(): Promise<boolean> {
    console.log('🔄 Intento de reconexión manual...');
    // Fallback a los datos de reconexión: disconnect() vacía serverIp/myName y el
    // reintento contra IP vacía era el síntoma del bug 2
    const ip = this.serverIp || this.reconnectionData.serverIp;
    const name = this.myName || this.reconnectionData.playerName;
    if (!ip || !name) {
      console.log('❌ Sin IP/nombre para reconectar (ni actuales ni guardados)');
      return false;
    }
    const connected = await this.connectToDevice(ip, name);
    
    if (connected) {
      console.log('✅ Reconexión manual exitosa');
      // Mantener protección contra desconexiones rápidas
      this.isReconnecting = true;
      setTimeout(() => {
        this.isReconnecting = false;
      }, 3000);
      await new Promise(resolve => setTimeout(resolve, 500));
      this.sendEvent({
        type: 'REQUEST_SYNC',
        data: { playerName: this.myName }
      });
      return true;
    }
    
    console.log('❌ Reconexión manual fallida');
    return false;
  }

  showReconnectionModal() {
    this.eventCallbacks.forEach(callback => callback({
      type: 'SHOW_RECONNECTION_MODAL',
      data: {}
    }));
  }

  getServerIp(): string {
    return this.serverIp;
  }

  getServerIdentifier(): string {
    // Extraer el último octeto de la IP (1-3 dígitos)
    const parts = this.serverIp.split('.');
    return parts[3] || '0';
  }

  async buildIpFromIdentifier(identifier: string): Promise<string> {
    // Obtener nuestra IP local
    const myIp = await this.getLocalIpAddress();
    const parts = myIp.split('.');
    
    // Reemplazar el último octeto con el identificador
    parts[3] = identifier;
    
    return parts.join('.');
  }
  
  // ========== CALLBACKS ==========
  onEvent(callback: EventCallback) {
    this.eventCallbacks.push(callback);
  }

  removeEventListener(callback: EventCallback) {
    this.eventCallbacks = this.eventCallbacks.filter(cb => cb !== callback);
  }

  // ========== DESCONEXIÓN ==========
  async disconnect() {
    try {
      // Guardar datos para reconexión ANTES de desconectar
      this.reconnectionData = {
        wasConnected: this.connectedPlayers.length > 0,
        role: this.getRole(),
        serverIp: this.serverIp,
        playerName: this.myName,
        gameState: this.gameState,
        currentGameConfig: this.currentGameConfig,
        currentRoundLetter: this.currentRoundLetter,
        currentRoundListName: this.currentRoundListName,
        currentRoundListId: this.currentRoundListId,
        currentRoundVersionId: this.currentRoundVersionId,
        expectedPlayers: [...this.connectedPlayers]
      };
      
      console.log('💾 Datos de reconexión guardados:', this.reconnectionData);
      
      // Detener heartbeat, watchdog y timeout de puntuaciones si existen
      this.stopHeartbeat();
      this.stopClientWatchdog();
      this.clearScoreTimeout();

      // Un disconnect es un desmontaje deliberado: el snapshot persistido ya no aplica
      // (spec §10.1). Fire-and-forget.
      clearReconnectionState();

      // SERVIDOR: cerrar servidor y todos los sockets cliente
      if (this.isServer && this.server) {
        // Cerrar todos los sockets de clientes
        this.clients.forEach((socket, playerName) => {
          try {
            socket.destroy();
            console.log(`🔌 Socket cerrado para: ${playerName}`);
          } catch (error) {
            console.error(`Error cerrando socket de ${playerName}:`, error);
          }
        });
        this.clients.clear();
        
        // Cerrar servidor
        this.server.close(() => {
          console.log('🛑 Servidor cerrado completamente');
        });
        this.server = null;
      }
      
      // CLIENTE: cerrar socket cliente
      if (!this.isServer && this.clientSocket) {
        try {
          this.clientSocket.destroy();
          this.clientSocket = null;
          console.log('🔌 Socket cliente cerrado');
        } catch (error) {
          console.error('Error cerrando socket cliente:', error);
        }
      }

      // Limpiar estado (pero mantener reconnectionData)
      this.connectedPlayers = [];
      this.isServer = false;
      this.gameState = 'waiting';
      this.pendingReconnections = [];
      this.submittedScores.clear();
      this.lastHeartbeatReceived.clear();
      this.serverIp = '';
      this.myName = '';
      this.currentGameConfig = null;
      this.currentRoundLetter = '';
      this.currentRoundListName = '';
      this.currentRoundListId = 0;
      this.currentRoundVersionId = '';
      this.expectedPlayersAfterReconnect = [];
      this.roundParticipants = [];
      this.lastPingReceived = 0;
      this.isReconnecting = false;
      
      // ⚠️ NO borrar eventCallbacks aquí - deben persistir entre partidas
      // Los componentes individuales gestionan su limpieza en sus useEffect cleanup

      console.log('✅ Desconexión completa');
    } catch (error) {
      console.error('❌ Error al desconectar:', error);
    }
  }

  saveReconnectionState() {
    // Vamos a background: parar el watchdog para que al despertar no dispare con el
    // reloj rancio y compita con la reconexión del App (se rearma al reconectar)
    this.stopClientWatchdog();

    this.reconnectionData = {
      wasConnected: this.connectedPlayers.length > 0,
      role: this.getRole(),
      serverIp: this.serverIp,
      playerName: this.myName,
      gameState: this.gameState,
      currentGameConfig: this.currentGameConfig,
      currentRoundLetter: this.currentRoundLetter,
      currentRoundListName: this.currentRoundListName,
      currentRoundListId: this.currentRoundListId,
      currentRoundVersionId: this.currentRoundVersionId,
      expectedPlayers: [...this.connectedPlayers]
    };

    // Persistir en AsyncStorage con marca de tiempo (spec §10.1): sobrevive a la muerte
    // del proceso en background. Fire-and-forget: Android da margen al ir a background.
    persistReconnectionState(this.reconnectionData);

    console.log('💾 Datos de reconexión guardados (memoria + disco):', this.reconnectionData);
  }

  // Restaurar el snapshot persistido tras un arranque en frío (spec §10.1)
  restoreReconnectionData(data: ReconnectionData) {
    this.reconnectionData = data;
    console.log('📥 Datos de reconexión restaurados desde disco:', data);
  }

  // Salida voluntaria del esclavo: avisar al maestro ANTES de cerrar (spec §10.4, bug 4)
  async leaveGame(): Promise<void> {
    if (!this.isServer && this.clientSocket) {
      this.sendEvent({
        type: 'PLAYER_LEAVING',
        data: { playerName: this.myName }
      });
      // Margen para que el aviso salga por el socket antes de destruirlo
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    await this.disconnect();
  }
  
  async attemptReconnect(): Promise<boolean> {
    console.log('🔄 Intentando reconexión...', this.reconnectionData);
    
    if (!this.reconnectionData.wasConnected) {
      console.log('⚠️ No había conexión previa, cancelando reconexión');
      return false;
    }
    
    try {
      if (this.reconnectionData.role === 'server') {
        // MAESTRO: reiniciar servidor
        console.log('👑 Reconectando como MAESTRO...');
        // startServer limpia el estado de ronda (es lo correcto para una partida nueva);
        // aquí se reanuda la misma, así que las puntuaciones ya recibidas se conservan
        const scoresSoFar = new Map(this.submittedScores);
        const started = await this.startServer(this.reconnectionData.playerName);

        if (started) {
          this.submittedScores = scoresSoFar;
          console.log('✅ Servidor reiniciado correctamente');
          this.gameState = this.reconnectionData.gameState;
          this.currentGameConfig = this.reconnectionData.currentGameConfig;
          this.currentRoundLetter = this.reconnectionData.currentRoundLetter;
          this.currentRoundListName = this.reconnectionData.currentRoundListName;
          this.currentRoundListId = this.reconnectionData.currentRoundListId;
          this.currentRoundVersionId = this.reconnectionData.currentRoundVersionId;
          
          // Guardar jugadores esperados (sin el maestro, ya está en connectedPlayers)
          this.expectedPlayersAfterReconnect = this.reconnectionData.expectedPlayers.filter(
            p => p !== this.myName
          );
          // Si la ronda seguía en marcha, los esperados eran sus participantes:
          // restaurar la lista para que el conteo de puntuaciones funcione (spec §10.3)
          if (this.gameState === 'playing' || this.gameState === 'scoring') {
            this.roundParticipants = [...this.reconnectionData.expectedPlayers];
          }
          console.log('⏳ Esperando reconexión de:', this.expectedPlayersAfterReconnect);
          console.log('✅ Estado de partida restaurado');
          return true;
        }
        return false;
        
      } else if (this.reconnectionData.role === 'client') {
        // ESCLAVO: reconectar al servidor
        console.log('🔌 Reconectando como ESCLAVO...');
        const connected = await this.connectToDevice(
          this.reconnectionData.serverIp,
          this.reconnectionData.playerName
        );
        
        if (connected) {
          console.log('✅ Reconectado al servidor, solicitando sincronización...');
          
          // Solicitar sincronización de estado
          await new Promise(resolve => setTimeout(resolve, 500));
          this.sendEvent({
            type: 'REQUEST_SYNC',
            data: { playerName: this.reconnectionData.playerName }
          });
          
          return true;
        }
        return false;
      }
      
      return false;
    } catch (error) {
      console.error('❌ Error en reconexión:', error);
      return false;
    }
  }

  // ========== RECONEXIÓN AUTOMÁTICA DEL ESCLAVO ==========
  private async attemptAutoReconnect() {
    // Evitar múltiples bucles de reconexión
    if (this.isReconnecting) {
      console.log('⚠️ Ya hay una reconexión en curso, ignorando...');
      return;
    }
    
    this.isReconnecting = true;
    const retryDelay = 4000;
    
    while (this.gameState === 'playing' && this.isReconnecting) {
      console.log('🔄 Intento de reconexión automática...');
      
      try {
        const connected = await this.connectToDevice(this.serverIp, this.myName);
        
        if (connected) {
          console.log('✅ Reconexión automática exitosa');
          // Mantener isReconnecting = true por 3 segundos más para ignorar desconexiones rápidas
          setTimeout(() => {
            this.isReconnecting = false;
          }, 3000);
          await new Promise(resolve => setTimeout(resolve, 500));
          this.sendEvent({
            type: 'REQUEST_SYNC',
            data: { playerName: this.myName }
          });
          return;
        }
      } catch (error) {
        console.error('❌ Error en intento de reconexión:', error);
      }
      
      // Esperar antes del siguiente intento
      await new Promise(resolve => setTimeout(resolve, retryDelay));
    }
    
    this.isReconnecting = false;
    
    // Si salimos del bucle (ya no estamos en playing), mostrar modal
    if (this.gameState !== 'playing') {
      console.log('📋 Timer terminó sin reconexión, mostrando modal...');
      this.showReconnectionModal();
    }
  }

  // ========== HEARTBEAT ==========
  private startHeartbeat() {
    if (!this.isServer) return;
    
    // Limpiar intervalo anterior si existe
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
    }
    
    // Iniciar nuevo intervalo
    this.heartbeatInterval = setInterval(() => {
      // Enviar ping a todos
      this.sendEvent({
        type: 'HEARTBEAT_PING',
        data: { timestamp: Date.now() }
      });
      
      // Verificar timeouts
      this.checkHeartbeatTimeouts();
    }, this.HEARTBEAT_INTERVAL);
    
    console.log('💓 Heartbeat iniciado');
  }

  private stopHeartbeat() {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
      console.log('💔 Heartbeat detenido');
    }
  }

  // ========== WATCHDOG DEL CLIENTE (spec §10.2 / bug 3.8) ==========
  // El esclavo vigila los PINGs del maestro: si desaparece sin avisar (crash, no un
  // background ordenado con SERVER_GOING_AWAY), no esperar al 'close' del socket.
  private startClientWatchdog() {
    this.stopClientWatchdog();
    this.lastPingReceived = Date.now();

    this.clientWatchdog = setInterval(() => {
      if (!this.clientSocket || this.isReconnecting) return;

      const silence = Date.now() - this.lastPingReceived;
      if (silence > this.CLIENT_PING_TIMEOUT) {
        console.log(`💔 Sin PING del maestro en ${Math.round(silence / 1000)}s: conexión perdida`);
        this.stopClientWatchdog();
        try { this.clientSocket.destroy(); } catch (e) {}
        // El 'close' del socket dispara la reconexión automática si estamos en partida;
        // en waiting no hay auto-reconexión, así que mostramos el modal manual
        if (this.gameState === 'waiting') {
          this.clientSocket = null;
          this.showReconnectionModal();
        }
      }
    }, 10000);

    console.log('🐕 Watchdog de PINGs del maestro iniciado');
  }

  private stopClientWatchdog() {
    if (this.clientWatchdog) {
      clearInterval(this.clientWatchdog);
      this.clientWatchdog = null;
    }
  }

  private checkHeartbeatTimeouts() {
    const now = Date.now();
    const disconnectedPlayers: string[] = [];
    
    this.connectedPlayers.forEach(playerName => {
      // Saltar el master (nosotros mismos)
      if (playerName === this.myName) return;
      // Saltar a quien espera reconexión: no expulsar a quien acaba de volver (spec §10.2)
      if (this.pendingReconnections.includes(playerName)) return;

      const lastHeartbeat = this.lastHeartbeatReceived.get(playerName) || 0;
      const timeSinceLastHeartbeat = now - lastHeartbeat;
      
      if (timeSinceLastHeartbeat > this.HEARTBEAT_TIMEOUT) {
        console.log('⚠️ Timeout detectado para:', playerName);
        disconnectedPlayers.push(playerName);
      }
    });
    
    // Eliminar jugadores desconectados
    disconnectedPlayers.forEach(playerName => {
      this.handlePlayerLeft(playerName);
      const socket = this.clients.get(playerName);
      if (socket) {
        socket.destroy();
        this.clients.delete(playerName);
      }
    });
  }

  // ========== GETTERS ==========
  getConnectedPlayers(): string[] {
    return this.connectedPlayers;
  }

  isConnected(): boolean {
    return this.connectedPlayers.length > 0;
  }

  getRole(): 'server' | 'client' | 'none' {
    // Por presencia de socket, no por connectedPlayers: un esclavo recién conectado
    // aún no ha recibido PLAYERS_LIST_UPDATE y su lista está vacía — reportar 'none'
    // ahí corrompía el snapshot de reconexión
    if (this.isServer && this.server) return 'server';
    if (!this.isServer && this.clientSocket) return 'client';
    return 'none';
  }

  // ¿Hay un bucle de auto-reconexión en marcha? (lo consulta App.tsx al volver de
  // background para no solapar una reconexión manual sobre la automática)
  isAutoReconnecting(): boolean {
    return this.isReconnecting;
  }

  // Participantes de la ronda que aún no han puntuado (para la UI del maestro, mejora c)
  getPendingScorers(): string[] {
    return this.roundParticipants.filter(p => !this.submittedScores.has(p));
  }

  getGameState(): 'waiting' | 'playing' | 'scoring' {
    return this.gameState;
  }
}

// Singleton
export const connectionManager = new ConnectionManager();