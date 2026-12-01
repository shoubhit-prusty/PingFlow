import pino from 'pino';
import { config } from './config.js';

// JSON logs in production (machines read them), pretty logs in development
// (humans read them). Same logger API either way.
const usePretty = config.NODE_ENV === 'development';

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
