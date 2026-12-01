import pino from 'pino';
import { config } from './config.js';

// JSON logs in production (machines read them), pretty logs in development
// (humans read them). Same logger API either way.
// (Pretty printing also costs CPU on every log line: use json for load tests.)
const usePretty = config.NODE_ENV === 'development' && config.LOG_FORMAT === 'pretty';

export const logger = pino({
  level: config.LOG_LEVEL,
  base: { service: 'pingflow' },
  ...(usePretty && {
    transport: {
      target: 'pino-pretty',
      options: { colorize: true, translateTime: 'SYS:HH:MM:ss', ignore: 'pid,hostname,service' },
    },
  }),
});
