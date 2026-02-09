const { constants } = require('bare-http2-parser')

module.exports = {
  ...constants,

  SESSION_SERVER: 0,
  SESSION_CLIENT: 1,

  HTTP2_HEADER_METHOD: ':method',
  HTTP2_HEADER_PATH: ':path',
  HTTP2_HEADER_SCHEME: ':scheme',
  HTTP2_HEADER_AUTHORITY: ':authority',
  HTTP2_HEADER_STATUS: ':status',
  HTTP2_HEADER_PROTOCOL: ':protocol',

  HTTP2_HEADER_CONTENT_TYPE: 'content-type',
  HTTP2_HEADER_CONTENT_LENGTH: 'content-length',

  HTTP2_METHOD_GET: 'GET',
  HTTP2_METHOD_HEAD: 'HEAD',
  HTTP2_METHOD_POST: 'POST',
  HTTP2_METHOD_PUT: 'PUT',
  HTTP2_METHOD_DELETE: 'DELETE',
  HTTP2_METHOD_CONNECT: 'CONNECT',
  HTTP2_METHOD_OPTIONS: 'OPTIONS',
  HTTP2_METHOD_PATCH: 'PATCH',

  SETTINGS_MAP: {
    headerTableSize: constants.SETTINGS_HEADER_TABLE_SIZE,
    enablePush: constants.SETTINGS_ENABLE_PUSH,
    maxConcurrentStreams: constants.SETTINGS_MAX_CONCURRENT_STREAMS,
    initialWindowSize: constants.SETTINGS_INITIAL_WINDOW_SIZE,
    maxFrameSize: constants.SETTINGS_MAX_FRAME_SIZE,
    maxHeaderListSize: constants.SETTINGS_MAX_HEADER_LIST_SIZE
  }
}
