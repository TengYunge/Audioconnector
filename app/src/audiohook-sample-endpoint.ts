import { FastifyInstance } from 'fastify';
import { S3Client } from '@aws-sdk/client-s3';
import dotenv from 'dotenv';
import { RecordedSession, RecordingBucket } from './recordedsession';
import { initiateRequestAuthentication, verifyRequestSignature } from './authenticator';
import { isUuid, httpsignature as httpsig, ServerSession, createServerSession } from '../audiohook';
import type { JsonObject } from '../audiohook'; 
import { addAgentAssist } from './agentassist-hack';
import { SessionWebsocketStatsTracker } from './session-websocket-stats-tracker';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';

dotenv.config();

const isDev = process.env['NODE_ENV'] !== 'production';

declare module 'fastify' {
  interface FastifyRequest {
    authenticated?: boolean;
  }
}

type AuthStrategy = 'request' | 'session';

export const addAudiohookSampleRoute = (fastify: FastifyInstance, path: string): void => {
  const fileLogRoot = process.env['LOG_ROOT_DIR'] ?? process.cwd();
  const recordingS3Bucket = process.env['RECORDING_S3_BUCKET'] ?? null;

  const lambdaName = process.env['DISCONNECT_OUTPUT_LAMBDA_NAME'];
  const lambdaRegion = process.env['AWS_REGION'] ?? process.env['AWS_DEFAULT_REGION'];
  const lambdaClient = lambdaName ? new LambdaClient({ region: lambdaRegion }) : null;

  async function fetchOutputVariablesFromLambda(params: {
    sessionId: string;
    organizationId?: string;
    correlationId?: string;
    inputVariables?: JsonObject;
  }): Promise<JsonObject | null> {
    if (!lambdaClient || !lambdaName) return null;

    const payload = {
      sessionId: params.sessionId,
      organizationId: params.organizationId ?? null,
      correlationId: params.correlationId ?? null,
      inputVariables: params.inputVariables ?? null,
    };

    const res = await lambdaClient.send(
      new InvokeCommand({
        FunctionName: lambdaName,
        InvocationType: 'RequestResponse',
        Payload: Buffer.from(JSON.stringify(payload)),
      })
    );

    if (res.FunctionError) {
      throw new Error(`Lambda FunctionError: ${res.FunctionError}`);
    }

    const raw = res.Payload ? Buffer.from(res.Payload).toString('utf-8') : '';
    if (!raw) return null;

    const parsed = JSON.parse(raw);
    const body = typeof parsed?.body === 'string' ? JSON.parse(parsed.body) : parsed?.body;
    const output = body ?? parsed;

    if (output && typeof output === 'object' && !Array.isArray(output)) {
      return output as JsonObject;
    }
    return null;
  }

  fastify.log.info(`LocalLogRootDir: ${fileLogRoot}`);
  fastify.log.info(`Recording S3 bucket: ${recordingS3Bucket ?? '<none>'}`);

  const recordingBucket: RecordingBucket | null = recordingS3Bucket
    ? { service: new S3Client({}), name: recordingS3Bucket }
    : null;

  const authStrategy: AuthStrategy =
    process.env['SESSION_AUTH_STRATEGY'] === 'request' ? 'request' : 'session';

  fastify.get<{
    Headers: {
      'audiohook-session-id'?: string;
      'audiohook-organization-id'?: string;
      'audiohook-correlation-id'?: string;
      'x-api-key'?: string;
      signature?: string;
      'signature-input'?: string;
    };
  }>(
    path,
    {
      websocket: true,
      onRequest: async (request, reply): Promise<unknown> => {
        request.authenticated = false;
        if (authStrategy === 'request') {
          const result = await verifyRequestSignature({ request });
          if (result.code !== 'VERIFIED') {
            request.log.info(`Signature verification failure: ${JSON.stringify(result)}`);
            reply.code(401);
            return reply.send('Signature verification failed');
          }
          request.authenticated = true;
        }
        return;
      },
    },
    (connection, request) => {
      request.log.info(
        `Websocket Request - URI: <${request.url}>, SocketRemoteAddr: ${request.socket.remoteAddress}, Headers: ${JSON.stringify(
          request.headers,
          null,
          1
        )}`
      );

      const sessionId = httpsig.queryCanonicalizedHeaderField(request.headers, 'audiohook-session-id');
      if (!sessionId || !isUuid(sessionId)) {
        throw new RangeError('Missing or invalid "audiohook-session-id" header field');
      }
      if (isDev && connection.socket.binaryType !== 'nodebuffer') {
        throw new Error(`WebSocket binary type '${connection.socket.binaryType}' not supported`);
      }

      const logLevel = isDev ? 'debug' : 'info';
      const logger = request.log.child({ session: sessionId }, { level: logLevel });

      const ws = new SessionWebsocketStatsTracker(connection.socket);

      let session: ServerSession;
      if (recordingBucket) {
        const recorder = RecordedSession.create({
          ws,
          sessionId,
          requestHeader: request.headers,
          requestUri: request.url,
          outerLogger: logger,
          outerLogLevel: logLevel,
          filePathRoot: fileLogRoot,
          recordingBucket,
        });
        logger.info(`Session created. Logging sidecar file: ${recorder.sidecar.filepath}`);
        session = recorder.session;
      } else {
        session = createServerSession({ ws, id: sessionId, logger });
      }

      if (!(request.authenticated ?? false)) {
        initiateRequestAuthentication({ session, request });
      }

      addAgentAssist(session);

      const lifecycleToken = fastify.lifecycle.registerSession(() => {
        logger.info('Service shutdown announced, trigger reconnect');
      });

      session.addFiniHandler(() => lifecycleToken.unregister());

      session.addOpenHandler(ws.createTrackingHandler());
      session.addFiniHandler(() => {
        fastify.log.info({ session: sessionId }, `Session statistics - ${ws.loggableSummary()}`);
      });

      const disconnectAfterMsRaw = Number(process.env['DISCONNECT_AFTER_MS'] ?? '10000');
      const disconnectAfterMs =
        Number.isFinite(disconnectAfterMsRaw) && disconnectAfterMsRaw > 0 ? disconnectAfterMsRaw : 20000;

      let disconnectTimer: NodeJS.Timeout | null = null;
      let outputVariables: JsonObject | undefined;

      session.addOpenHandler((context) => {
        if (disconnectTimer) return;

	const inputVariables = 
		context.openParams.inputVariables &&
		typeof context.openParams.inputVariables === 'object' &&
		!Array.isArray(context.openParams.inputVariables) ? (context.openParams.inputVariables as JsonObject) : {};

        logger.info(`Scheduling disconnect in ${disconnectAfterMs}ms (after OPEN)`);

        disconnectTimer = setTimeout(async () => {
          try {
            const organizationId =
              httpsig.queryCanonicalizedHeaderField(request.headers, 'audiohook-organization-id') ?? undefined;

            const correlationId =
              httpsig.queryCanonicalizedHeaderField(request.headers, 'audiohook-correlation-id') ?? undefined;

            try {
              const fetched = await fetchOutputVariablesFromLambda({
                sessionId,
                organizationId,
                correlationId,
		inputVariables,
              });
              if (fetched) outputVariables = fetched;
            } catch (e) {
              logger.error({ err: e }, 'Failed to fetch outputVariables from Lambda');
              outputVariables = { lambdaError: 'failed_to_fetch_output_variables' };
            }

            session.disconnect(
              'completed',
              `server timeout after ${disconnectAfterMs}ms`,
              outputVariables
            );

            setTimeout(() => {
              try {
                connection.socket.close(1000, 'server timeout');
              } catch (e) {
                logger.warn({ err: e }, 'socket.close failed');
              }
            }, 150);
          } catch (e) {
            logger.error({ err: e }, 'disconnect timer failed');
            try {
              connection.socket.close(1011, 'server error');
            } catch (_) {
              // ignore
            }
          }
        }, disconnectAfterMs);
      });

      session.addFiniHandler(() => {
        if (disconnectTimer) {
          clearTimeout(disconnectTimer);
          disconnectTimer = null;
        }
      });
    }
  );
};

