#include <assert.h>
#include <bare.h>
#include <jstl/std.h>
#include <nghttp2/nghttp2.h>
#include <string.h>

using on_headers_t = js_function_t<void, int32_t, int32_t, js_array_t, bool>;
using on_data_t = js_function_t<void, int32_t, js_arraybuffer_t, uint32_t, uint32_t>;
using on_stream_end_t = js_function_t<void, int32_t>;
using on_stream_close_t = js_function_t<void, int32_t, uint32_t>;
using on_stream_drain_t = js_function_t<void, int32_t>;
using on_want_trailers_t = js_function_t<void, int32_t>;
using on_settings_t = js_function_t<void, bool>;
using on_ping_t = js_function_t<void, js_typedarray_t<uint8_t>>;
using on_goaway_t = js_function_t<void, uint32_t, int32_t, js_typedarray_t<uint8_t>>;
using on_send_t = js_function_t<bool, js_arraybuffer_t>;

// Output is gathered across frames up to this size before being handed to
// JavaScript, as every hand-off is a separate write to the socket.
static const size_t bare_http2__send_batch_size = 65536;

struct bare_http2_session_t;

struct bare_http2_stream_t {
  bare_http2_session_t *session;

  // The chunk being sent, which is held on to until nghttp2 has copied all of
  // it into DATA frames.
  js_persistent_t<js_typedarray_t<uint8_t>> chunk;
  const uint8_t *data;
  size_t len;

  bool eof;
  bool deferred;
  bool wait_for_trailers;

  bare_http2_stream_t *prev;
  bare_http2_stream_t *next;
};

struct bare_http2_session_t {
  js_env_t *env;
  nghttp2_session *session;
  js_deferred_teardown_t *teardown;

  // nghttp2 must not be deleted from inside one of its own callbacks, so a
  // session destroyed while in a call to nghttp2 is only marked as closing and
  // deleted once that call returns.
  int depth;
  bool closing;

  // nghttp2 does not report the streams it still holds when it is deleted, so
  // they are tracked here to be freed along with it.
  bare_http2_stream_t *streams;

  // The input of the current call to `nghttp2_session_mem_recv2()`, which DATA
  // payloads point into and can be handed out as views of.
  const uint8_t *input;
  size_t input_len;
  js_arraybuffer_t input_arraybuffer;
  size_t input_offset;

  js_persistent_t<js_array_t> headers;
  uint32_t headers_len;

  js_persistent_t<on_headers_t> on_headers;
  js_persistent_t<on_data_t> on_data;
  js_persistent_t<on_stream_end_t> on_stream_end;
  js_persistent_t<on_stream_close_t> on_stream_close;
  js_persistent_t<on_stream_drain_t> on_stream_drain;
  js_persistent_t<on_want_trailers_t> on_want_trailers;
  js_persistent_t<on_settings_t> on_settings;
  js_persistent_t<on_ping_t> on_ping;
  js_persistent_t<on_goaway_t> on_goaway;
  js_persistent_t<on_send_t> on_send;
};

template <typename... A>
static int
bare_http2__call(bare_http2_session_t *s, const js_persistent_t<js_function_t<void, A...>> &ref, std::type_identity_t<A>... args) {
  int err;

  if (s->closing) return NGHTTP2_ERR_CALLBACK_FAILURE;

  js_scope_t scope(s->env);

  js_function_t<void, A...> fn;
  err = js_get_reference_value(s->env, ref, fn);
  assert(err == 0);

  err = js_call_function<js_type_options_t{}, A...>(s->env, fn, args...);

  return err < 0 ? NGHTTP2_ERR_CALLBACK_FAILURE : 0;
}

template <typename R, typename... A>
static int
bare_http2__call(bare_http2_session_t *s, const js_persistent_t<js_function_t<R, A...>> &ref, R &result, std::type_identity_t<A>... args) {
  int err;

  if (s->closing) return NGHTTP2_ERR_CALLBACK_FAILURE;

  js_scope_t scope(s->env);

  js_function_t<R, A...> fn;
  err = js_get_reference_value(s->env, ref, fn);
  assert(err == 0);

  err = js_call_function<js_type_options_t{}, R, A...>(s->env, fn, args..., result);

  return err < 0 ? NGHTTP2_ERR_CALLBACK_FAILURE : 0;
}

static bare_http2_stream_t *
bare_http2__stream_create(bare_http2_session_t *s, bool wait_for_trailers) {
  auto stream = new bare_http2_stream_t();

  stream->session = s;
  stream->deferred = true;
  stream->wait_for_trailers = wait_for_trailers;

  stream->next = s->streams;
  if (s->streams) s->streams->prev = stream;
  s->streams = stream;

  return stream;
}

static void
bare_http2__stream_destroy(bare_http2_stream_t *stream) {
  auto s = stream->session;

  if (stream->prev) stream->prev->next = stream->next;
  else s->streams = stream->next;

  if (stream->next) stream->next->prev = stream->prev;

  delete stream;
}

static bare_http2_stream_t *
bare_http2__stream_get(bare_http2_session_t *s, int32_t stream_id) {
  return static_cast<bare_http2_stream_t *>(nghttp2_session_get_stream_user_data(s->session, stream_id));
}

static void
bare_http2__stream_resume(bare_http2_session_t *s, bare_http2_stream_t *stream, int32_t stream_id) {
  if (!stream->deferred) return;

  stream->deferred = false;

  nghttp2_session_resume_data(s->session, stream_id);
}

static bool
bare_http2__is_open(bare_http2_session_t *s) {
  return s->session != nullptr && !s->closing;
}

static void
bare_http2__close(bare_http2_session_t *s) {
  int err;

  nghttp2_session_del(s->session);
  s->session = nullptr;
  s->closing = false;

  while (s->streams) bare_http2__stream_destroy(s->streams);

  s->headers.reset();

  s->on_headers.reset();
  s->on_data.reset();
  s->on_stream_end.reset();
  s->on_stream_close.reset();
  s->on_stream_drain.reset();
  s->on_want_trailers.reset();
  s->on_settings.reset();
  s->on_ping.reset();
  s->on_goaway.reset();
  s->on_send.reset();

  err = js_finish_deferred_teardown_callback(s->teardown);
  assert(err == 0);

  s->teardown = nullptr;
}

static void
bare_http2__enter(bare_http2_session_t *s) {
  s->depth++;
}

// Returns whether the session is still open.
static bool
bare_http2__leave(bare_http2_session_t *s) {
  if (--s->depth == 0 && s->closing) {
    bare_http2__close(s);

    return false;
  }

  return true;
}

// Header fields are sent as Latin-1, one byte per character, with all names
// and values packed into a single buffer that the entries point into.
static int
bare_http2__nva(
  js_env_t *env,
  const std::vector<js_string_t> &names,
  const std::vector<js_string_t> &values,
  std::vector<nghttp2_nv> &nva,
  std::vector<latin1_t> &buffer
) {
  int err;

  nva.resize(names.size());

  size_t total = 0;

  for (size_t i = 0; i < names.size(); i++) {
    err = js_get_value_string_latin1(env, names[i], nullptr, 0, nva[i].namelen);
    if (err < 0) return err;

    err = js_get_value_string_latin1(env, values[i], nullptr, 0, nva[i].valuelen);
    if (err < 0) return err;

    total += nva[i].namelen + nva[i].valuelen;
  }

  buffer.resize(total);

  auto data = buffer.data();

  for (size_t i = 0; i < names.size(); i++) {
    err = js_get_value_string_latin1(env, names[i], data, nva[i].namelen, nva[i].namelen);
    if (err < 0) return err;

    nva[i].name = data;
    data += nva[i].namelen;

    err = js_get_value_string_latin1(env, values[i], data, nva[i].valuelen, nva[i].valuelen);
    if (err < 0) return err;

    nva[i].value = data;
    data += nva[i].valuelen;

    nva[i].flags = NGHTTP2_NV_FLAG_NONE;
  }

  return 0;
}

static int
bare_http2__on_begin_headers(nghttp2_session *, const nghttp2_frame *, void *user_data) {
  int err;

  auto s = static_cast<bare_http2_session_t *>(user_data);

  if (s->closing) return NGHTTP2_ERR_CALLBACK_FAILURE;

  js_scope_t scope(s->env);

  js_array_t headers;
  err = js_create_array(s->env, headers);
  assert(err == 0);

  err = js_create_reference(s->env, headers, s->headers);
  assert(err == 0);

  s->headers_len = 0;

  return 0;
}

static int
bare_http2__on_header(
  nghttp2_session *,
  const nghttp2_frame *,
  const uint8_t *name,
  size_t name_len,
  const uint8_t *value,
  size_t value_len,
  uint8_t,
  void *user_data
) {
  int err;

  auto s = static_cast<bare_http2_session_t *>(user_data);

  if (s->closing) return NGHTTP2_ERR_CALLBACK_FAILURE;

  js_scope_t scope(s->env);

  js_array_t headers;
  err = js_get_reference_value(s->env, s->headers, headers);
  assert(err == 0);

  // Field values may carry any octet but control characters, so they are read
  // as Latin-1 to keep every one of them, as Node.js does.
  js_string_t name_string;
  err = js_create_string_latin1(s->env, name, name_len, name_string);
  if (err < 0) return NGHTTP2_ERR_CALLBACK_FAILURE;

  js_string_t value_string;
  err = js_create_string_latin1(s->env, value, value_len, value_string);
  if (err < 0) return NGHTTP2_ERR_CALLBACK_FAILURE;

  err = js_set_element(s->env, headers, s->headers_len++, name_string);
  if (err < 0) return NGHTTP2_ERR_CALLBACK_FAILURE;

  err = js_set_element(s->env, headers, s->headers_len++, value_string);
  if (err < 0) return NGHTTP2_ERR_CALLBACK_FAILURE;

  return 0;
}

static int
bare_http2__on_data_chunk_recv(
  nghttp2_session *,
  uint8_t,
  int32_t stream_id,
  const uint8_t *data,
  size_t len,
  void *user_data
) {
  int err;

  auto s = static_cast<bare_http2_session_t *>(user_data);

  if (s->input && data >= s->input && data + len <= s->input + s->input_len) {
    auto offset = s->input_offset + (data - s->input);

    return bare_http2__call(s, s->on_data, stream_id, s->input_arraybuffer, static_cast<uint32_t>(offset), static_cast<uint32_t>(len));
  }

  js_scope_t scope(s->env);

  js_arraybuffer_t copy;
  err = js_create_arraybuffer(s->env, data, len, copy);
  if (err < 0) return NGHTTP2_ERR_CALLBACK_FAILURE;

  return bare_http2__call(s, s->on_data, stream_id, copy, 0, static_cast<uint32_t>(len));
}

static int
bare_http2__on_stream_close(nghttp2_session *session, int32_t stream_id, uint32_t error_code, void *user_data) {
  auto s = static_cast<bare_http2_session_t *>(user_data);

  auto stream = bare_http2__stream_get(s, stream_id);

  if (stream) {
    nghttp2_session_set_stream_user_data(session, stream_id, nullptr);

    bare_http2__stream_destroy(stream);
  }

  return bare_http2__call(s, s->on_stream_close, stream_id, error_code);
}

static int
bare_http2__on_frame_recv(nghttp2_session *, const nghttp2_frame *frame, void *user_data) {
  int err;

  auto s = static_cast<bare_http2_session_t *>(user_data);

  js_scope_t scope(s->env);

  int32_t stream_id = frame->hd.stream_id;

  bool end_stream = (frame->hd.flags & NGHTTP2_FLAG_END_STREAM) != 0;

  switch (frame->hd.type) {
  case NGHTTP2_HEADERS: {
    js_array_t headers;
    err = js_get_reference_value(s->env, s->headers, headers);
    assert(err == 0);

    s->headers.reset();

    err = bare_http2__call(s, s->on_headers, stream_id, static_cast<int32_t>(frame->headers.cat), headers, end_stream);
    if (err < 0 || !end_stream) return err;

    return bare_http2__call(s, s->on_stream_end, stream_id);
  }

  case NGHTTP2_DATA:
    if (!end_stream) return 0;

    return bare_http2__call(s, s->on_stream_end, stream_id);

  case NGHTTP2_PUSH_PROMISE:
    s->headers.reset();

    return 0;

  case NGHTTP2_SETTINGS:
    return bare_http2__call(s, s->on_settings, (frame->hd.flags & NGHTTP2_FLAG_ACK) != 0);

  case NGHTTP2_PING: {
    if ((frame->hd.flags & NGHTTP2_FLAG_ACK) == 0) return 0;

    js_typedarray_t<uint8_t> payload;
    err = js_create_typedarray(s->env, frame->ping.opaque_data, sizeof(frame->ping.opaque_data), payload);
    if (err < 0) return NGHTTP2_ERR_CALLBACK_FAILURE;

    return bare_http2__call(s, s->on_ping, payload);
  }

  case NGHTTP2_GOAWAY: {
    js_typedarray_t<uint8_t> data;
    err = js_create_typedarray(s->env, frame->goaway.opaque_data, frame->goaway.opaque_data_len, data);
    if (err < 0) return NGHTTP2_ERR_CALLBACK_FAILURE;

    return bare_http2__call(s, s->on_goaway, frame->goaway.error_code, frame->goaway.last_stream_id, data);
  }
  }

  return 0;
}

static nghttp2_ssize
bare_http2__on_data_source_read(
  nghttp2_session *,
  int32_t stream_id,
  uint8_t *buf,
  size_t length,
  uint32_t *data_flags,
  nghttp2_data_source *source,
  void *user_data
) {
  int err;

  auto s = static_cast<bare_http2_session_t *>(user_data);

  if (s->closing) return NGHTTP2_ERR_CALLBACK_FAILURE;

  auto stream = static_cast<bare_http2_stream_t *>(source->ptr);

  size_t read = 0;

  if (stream->len > 0) {
    read = stream->len < length ? stream->len : length;

    memcpy(buf, stream->data, read);

    stream->data += read;
    stream->len -= read;
  } else if (!stream->eof) {
    stream->deferred = true;

    return NGHTTP2_ERR_DEFERRED;
  }

  if (stream->len == 0 && stream->eof) {
    *data_flags |= NGHTTP2_DATA_FLAG_EOF;

    if (stream->wait_for_trailers) {
      *data_flags |= NGHTTP2_DATA_FLAG_NO_END_STREAM;

      err = bare_http2__call(s, s->on_want_trailers, stream_id);
      if (err < 0) return err;
    }
  }

  // The chunk has been copied in full, so the next one may be written. This is
  // what holds writes back to the pace at which the peer lets data be sent.
  if (read > 0 && stream->len == 0) {
    stream->chunk.reset();
    stream->data = nullptr;

    err = bare_http2__call(s, s->on_stream_drain, stream_id);
    if (err < 0) return err;
  }

  return static_cast<nghttp2_ssize>(read);
}

static int
bare_http2__send(bare_http2_session_t *s, std::vector<uint8_t> &batch, bool &ok) {
  int err;

  js_scope_t scope(s->env);

  js_arraybuffer_t buffer;
  err = js_create_arraybuffer(s->env, batch.data(), batch.size(), buffer);
  if (err < 0) return err;

  batch.clear();

  return bare_http2__call(s, s->on_send, ok, buffer);
}

static void
bare_http2__on_teardown(js_deferred_teardown_t *, void *data) {
  auto s = static_cast<bare_http2_session_t *>(data);

  bare_http2__close(s);
}

static js_arraybuffer_t
bare_http2_session_create(
  js_env_t *env,
  js_receiver_t,
  bool is_server,
  on_headers_t on_headers,
  on_data_t on_data,
  on_stream_end_t on_stream_end,
  on_stream_close_t on_stream_close,
  on_stream_drain_t on_stream_drain,
  on_want_trailers_t on_want_trailers,
  on_settings_t on_settings,
  on_ping_t on_ping,
  on_goaway_t on_goaway,
  on_send_t on_send
) {
  int err;

  js_arraybuffer_t handle;

  bare_http2_session_t *s;
  err = js_create_arraybuffer(env, s, handle);
  assert(err == 0);

  s->env = env;

  err = js_create_reference(env, on_headers, s->on_headers);
  assert(err == 0);

  err = js_create_reference(env, on_data, s->on_data);
  assert(err == 0);

  err = js_create_reference(env, on_stream_end, s->on_stream_end);
  assert(err == 0);

  err = js_create_reference(env, on_stream_close, s->on_stream_close);
  assert(err == 0);

  err = js_create_reference(env, on_stream_drain, s->on_stream_drain);
  assert(err == 0);

  err = js_create_reference(env, on_want_trailers, s->on_want_trailers);
  assert(err == 0);

  err = js_create_reference(env, on_settings, s->on_settings);
  assert(err == 0);

  err = js_create_reference(env, on_ping, s->on_ping);
  assert(err == 0);

  err = js_create_reference(env, on_goaway, s->on_goaway);
  assert(err == 0);

  err = js_create_reference(env, on_send, s->on_send);
  assert(err == 0);

  nghttp2_session_callbacks *callbacks;
  err = nghttp2_session_callbacks_new(&callbacks);
  assert(err == 0);

  nghttp2_session_callbacks_set_on_begin_headers_callback(callbacks, bare_http2__on_begin_headers);
  nghttp2_session_callbacks_set_on_header_callback(callbacks, bare_http2__on_header);
  nghttp2_session_callbacks_set_on_data_chunk_recv_callback(callbacks, bare_http2__on_data_chunk_recv);
  nghttp2_session_callbacks_set_on_stream_close_callback(callbacks, bare_http2__on_stream_close);
  nghttp2_session_callbacks_set_on_frame_recv_callback(callbacks, bare_http2__on_frame_recv);

  nghttp2_option *option;
  err = nghttp2_option_new(&option);
  assert(err == 0);

  // Received data is only acknowledged once it has been read, which is how the
  // peer is held back when it sends faster than it is being read.
  nghttp2_option_set_no_auto_window_update(option, 1);

  if (is_server) {
    err = nghttp2_session_server_new2(&s->session, callbacks, s, option);
  } else {
    err = nghttp2_session_client_new2(&s->session, callbacks, s, option);
  }

  assert(err == 0);

  nghttp2_option_del(option);
  nghttp2_session_callbacks_del(callbacks);

  err = js_add_deferred_teardown_callback(env, bare_http2__on_teardown, s, &s->teardown);
  assert(err == 0);

  return handle;
}

static void
bare_http2_session_destroy(js_env_t *, js_receiver_t, js_arraybuffer_span_of_t<bare_http2_session_t, 1> s) {
  if (s->session == nullptr) return;

  if (s->depth > 0) s->closing = true;
  else bare_http2__close(s);
}

static int32_t
bare_http2_session_recv(js_env_t *env, js_receiver_t, js_arraybuffer_span_of_t<bare_http2_session_t, 1> s, js_typedarray_t<uint8_t> data) {
  int err;

  if (!bare_http2__is_open(s)) return 0;

  uint8_t *input;
  err = js_get_typedarray_info(env, data, input, s->input_len, s->input_arraybuffer, s->input_offset);
  assert(err == 0);

  s->input = input;

  bare_http2__enter(s);

  auto rv = nghttp2_session_mem_recv2(s->session, s->input, s->input_len);

  s->input = nullptr;

  if (!bare_http2__leave(s)) return 0;

  return rv < 0 ? static_cast<int32_t>(rv) : 0;
}

// Hands everything nghttp2 has to send to `on_send`, until there is nothing
// left or `on_send` asks for it to stop. Returns 0 in the first case, 1 in the
// second, 2 if nghttp2 has nothing left to read or write either, or a negative
// error code.
static int32_t
bare_http2_session_flush(js_env_t *, js_receiver_t, js_arraybuffer_span_of_t<bare_http2_session_t, 1> s) {
  int err;

  // A flush asked for from inside one is left to the one in progress, which
  // carries on until there is nothing left to send.
  if (!bare_http2__is_open(s) || s->depth > 0) return 0;

  bare_http2__enter(s);

  std::vector<uint8_t> batch;
  batch.reserve(bare_http2__send_batch_size);

  int32_t status = 0;

  while (!s->closing) {
    const uint8_t *data;
    auto len = nghttp2_session_mem_send2(s->session, &data);

    if (len < 0) {
      status = static_cast<int32_t>(len);
      break;
    }

    batch.insert(batch.end(), data, data + len);

    if (batch.empty()) break;

    if (len > 0 && batch.size() < bare_http2__send_batch_size) continue;

    bool ok;
    err = bare_http2__send(s, batch, ok);

    if (err < 0) {
      status = NGHTTP2_ERR_CALLBACK_FAILURE;
      break;
    }

    if (len == 0) break;

    if (!ok) {
      status = 1;
      break;
    }
  }

  if (!bare_http2__leave(s)) return 0;

  if (status == 0 && !nghttp2_session_want_read(s->session) && !nghttp2_session_want_write(s->session)) status = 2;

  return status;
}

static void
bare_http2_session_consume(js_env_t *, js_receiver_t, js_arraybuffer_span_of_t<bare_http2_session_t, 1> s, int32_t stream_id, uint32_t size) {
  if (!bare_http2__is_open(s)) return;

  // Data on a stream that is already gone still counts against the connection,
  // which nghttp2 handles when the stream cannot be found.
  nghttp2_session_consume(s->session, stream_id, size);
}

// Sets up the stream that a body is written through, if there is one.
static bare_http2_stream_t *
bare_http2__body(bare_http2_session_t *s, bool has_body, bool wait_for_trailers, nghttp2_data_provider2 &provider) {
  if (!has_body) return nullptr;

  auto stream = bare_http2__stream_create(s, wait_for_trailers);

  provider.source.ptr = stream;
  provider.read_callback = bare_http2__on_data_source_read;

  return stream;
}

static int32_t
bare_http2_submit_settings(
  js_env_t *,
  js_receiver_t,
  js_arraybuffer_span_of_t<bare_http2_session_t, 1> s,
  std::vector<std::pair<int32_t, uint32_t>> settings
) {
  if (!bare_http2__is_open(s)) return NGHTTP2_ERR_INVALID_STATE;

  std::vector<nghttp2_settings_entry> iv(settings.size());

  for (size_t i = 0; i < settings.size(); i++) {
    iv[i].settings_id = settings[i].first;
    iv[i].value = settings[i].second;
  }

  return nghttp2_submit_settings(s->session, NGHTTP2_FLAG_NONE, iv.data(), iv.size());
}

static int32_t
bare_http2_submit_request(
  js_env_t *env,
  js_receiver_t,
  js_arraybuffer_span_of_t<bare_http2_session_t, 1> s,
  std::vector<js_string_t> names,
  std::vector<js_string_t> values,
  bool has_body,
  bool wait_for_trailers
) {
  if (!bare_http2__is_open(s)) return NGHTTP2_ERR_INVALID_STATE;

  std::vector<nghttp2_nv> nva;
  std::vector<latin1_t> buffer;
  auto err = bare_http2__nva(env, names, values, nva, buffer);
  if (err < 0) return err;

  nghttp2_data_provider2 provider;
  auto stream = bare_http2__body(s, has_body, wait_for_trailers, provider);

  auto stream_id = nghttp2_submit_request2(s->session, nullptr, nva.data(), nva.size(), stream ? &provider : nullptr, stream);

  if (stream_id < 0 && stream) bare_http2__stream_destroy(stream);

  return stream_id;
}

static int32_t
bare_http2_submit_response(
  js_env_t *env,
  js_receiver_t,
  js_arraybuffer_span_of_t<bare_http2_session_t, 1> s,
  int32_t stream_id,
  std::vector<js_string_t> names,
  std::vector<js_string_t> values,
  bool has_body,
  bool wait_for_trailers
) {
  if (!bare_http2__is_open(s)) return NGHTTP2_ERR_INVALID_STATE;

  std::vector<nghttp2_nv> nva;
  std::vector<latin1_t> buffer;
  auto err = bare_http2__nva(env, names, values, nva, buffer);
  if (err < 0) return err;

  nghttp2_data_provider2 provider;
  auto stream = bare_http2__body(s, has_body, wait_for_trailers, provider);

  err = nghttp2_submit_response2(s->session, stream_id, nva.data(), nva.size(), stream ? &provider : nullptr);

  if (stream) {
    if (err < 0) bare_http2__stream_destroy(stream);
    else nghttp2_session_set_stream_user_data(s->session, stream_id, stream);
  }

  return err;
}

static int32_t
bare_http2_submit_headers(
  js_env_t *env,
  js_receiver_t,
  js_arraybuffer_span_of_t<bare_http2_session_t, 1> s,
  int32_t stream_id,
  std::vector<js_string_t> names,
  std::vector<js_string_t> values,
  bool end_stream
) {
  if (!bare_http2__is_open(s)) return NGHTTP2_ERR_INVALID_STATE;

  std::vector<nghttp2_nv> nva;
  std::vector<latin1_t> buffer;
  auto err = bare_http2__nva(env, names, values, nva, buffer);
  if (err < 0) return err;

  auto flags = end_stream ? NGHTTP2_FLAG_END_STREAM : NGHTTP2_FLAG_NONE;

  return nghttp2_submit_headers(s->session, flags, stream_id, nullptr, nva.data(), nva.size(), nullptr);
}

static int32_t
bare_http2_submit_goaway(js_env_t *, js_receiver_t, js_arraybuffer_span_of_t<bare_http2_session_t, 1> s, uint32_t error_code) {
  if (!bare_http2__is_open(s)) return NGHTTP2_ERR_INVALID_STATE;

  auto last_stream_id = nghttp2_session_get_last_proc_stream_id(s->session);

  return nghttp2_submit_goaway(s->session, NGHTTP2_FLAG_NONE, last_stream_id, error_code, nullptr, 0);
}

static int32_t
bare_http2_submit_rst_stream(js_env_t *, js_receiver_t, js_arraybuffer_span_of_t<bare_http2_session_t, 1> s, int32_t stream_id, uint32_t error_code) {
  if (!bare_http2__is_open(s)) return NGHTTP2_ERR_INVALID_STATE;

  return nghttp2_submit_rst_stream(s->session, NGHTTP2_FLAG_NONE, stream_id, error_code);
}

static int32_t
bare_http2_submit_ping(js_env_t *, js_receiver_t, js_arraybuffer_span_of_t<bare_http2_session_t, 1> s, js_typedarray_span_t<uint8_t> payload) {
  if (!bare_http2__is_open(s)) return NGHTTP2_ERR_INVALID_STATE;

  if (payload.size() != 8) return NGHTTP2_ERR_INVALID_ARGUMENT;

  return nghttp2_submit_ping(s->session, NGHTTP2_FLAG_NONE, payload.data());
}

static int32_t
bare_http2_stream_write(js_env_t *env, js_receiver_t, js_arraybuffer_span_of_t<bare_http2_session_t, 1> s, int32_t stream_id, js_typedarray_t<uint8_t> chunk) {
  int err;

  if (!bare_http2__is_open(s)) return NGHTTP2_ERR_INVALID_STATE;

  auto stream = bare_http2__stream_get(s, stream_id);

  if (stream == nullptr) return NGHTTP2_ERR_STREAM_CLOSED;

  if (stream->len > 0 || stream->eof) return NGHTTP2_ERR_INVALID_STATE;

  uint8_t *data;
  size_t len;
  err = js_get_typedarray_info(env, chunk, data, len);
  assert(err == 0);

  if (len == 0) return NGHTTP2_ERR_INVALID_ARGUMENT;

  err = js_create_reference(env, chunk, stream->chunk);
  assert(err == 0);

  stream->data = data;
  stream->len = len;

  bare_http2__stream_resume(s, stream, stream_id);

  return 0;
}

static int32_t
bare_http2_stream_end(js_env_t *, js_receiver_t, js_arraybuffer_span_of_t<bare_http2_session_t, 1> s, int32_t stream_id) {
  if (!bare_http2__is_open(s)) return NGHTTP2_ERR_INVALID_STATE;

  auto stream = bare_http2__stream_get(s, stream_id);

  // A stream sent without a body has nothing left to end.
  if (stream == nullptr) return 0;

  stream->eof = true;

  bare_http2__stream_resume(s, stream, stream_id);

  return 0;
}

static int32_t
bare_http2_session_terminate(js_env_t *, js_receiver_t, js_arraybuffer_span_of_t<bare_http2_session_t, 1> s, uint32_t error_code) {
  if (!bare_http2__is_open(s)) return NGHTTP2_ERR_INVALID_STATE;

  return nghttp2_session_terminate_session(s->session, error_code);
}

static int32_t
bare_http2_session_set_local_window_size(js_env_t *, js_receiver_t, js_arraybuffer_span_of_t<bare_http2_session_t, 1> s, int32_t stream_id, int32_t window_size) {
  if (!bare_http2__is_open(s)) return NGHTTP2_ERR_INVALID_STATE;

  return nghttp2_session_set_local_window_size(s->session, NGHTTP2_FLAG_NONE, stream_id, window_size);
}

static bool
bare_http2_session_want_read(js_env_t *, js_receiver_t, js_arraybuffer_span_of_t<bare_http2_session_t, 1> s) {
  return bare_http2__is_open(s) && nghttp2_session_want_read(s->session) != 0;
}

static bool
bare_http2_session_want_write(js_env_t *, js_receiver_t, js_arraybuffer_span_of_t<bare_http2_session_t, 1> s) {
  return bare_http2__is_open(s) && nghttp2_session_want_write(s->session) != 0;
}

static uint32_t
bare_http2_session_get_local_setting(js_env_t *, js_receiver_t, js_arraybuffer_span_of_t<bare_http2_session_t, 1> s, int32_t id) {
  if (!bare_http2__is_open(s)) return 0;

  return nghttp2_session_get_local_settings(s->session, static_cast<nghttp2_settings_id>(id));
}

static uint32_t
bare_http2_session_get_remote_setting(js_env_t *, js_receiver_t, js_arraybuffer_span_of_t<bare_http2_session_t, 1> s, int32_t id) {
  if (!bare_http2__is_open(s)) return 0;

  return nghttp2_session_get_remote_settings(s->session, static_cast<nghttp2_settings_id>(id));
}

static int32_t
bare_http2_session_get_local_window_size(js_env_t *, js_receiver_t, js_arraybuffer_span_of_t<bare_http2_session_t, 1> s) {
  if (!bare_http2__is_open(s)) return 0;

  return nghttp2_session_get_local_window_size(s->session);
}

static int32_t
bare_http2_session_get_remote_window_size(js_env_t *, js_receiver_t, js_arraybuffer_span_of_t<bare_http2_session_t, 1> s) {
  if (!bare_http2__is_open(s)) return 0;

  return nghttp2_session_get_remote_window_size(s->session);
}

static uint32_t
bare_http2_session_get_next_stream_id(js_env_t *, js_receiver_t, js_arraybuffer_span_of_t<bare_http2_session_t, 1> s) {
  if (!bare_http2__is_open(s)) return 0;

  return nghttp2_session_get_next_stream_id(s->session);
}

static std::string
bare_http2_strerror(js_env_t *, js_receiver_t, int32_t code) {
  return nghttp2_strerror(code);
}

static std::string
bare_http2_error_name(js_env_t *, js_receiver_t, uint32_t code) {
  return nghttp2_http2_strerror(code);
}

static js_value_t *
bare_http2_exports(js_env_t *env, js_value_t *exports) {
  int err;

#define V(name, fn) \
  err = js_set_property<fn>(env, exports, name); \
  assert(err == 0);

  V("sessionCreate", bare_http2_session_create)
  V("sessionDestroy", bare_http2_session_destroy)
  V("sessionRecv", bare_http2_session_recv)
  V("sessionFlush", bare_http2_session_flush)
  V("sessionConsume", bare_http2_session_consume)
  V("sessionTerminate", bare_http2_session_terminate)
  V("sessionSetLocalWindowSize", bare_http2_session_set_local_window_size)
  V("sessionWantRead", bare_http2_session_want_read)
  V("sessionWantWrite", bare_http2_session_want_write)
  V("sessionGetLocalSetting", bare_http2_session_get_local_setting)
  V("sessionGetRemoteSetting", bare_http2_session_get_remote_setting)
  V("sessionGetLocalWindowSize", bare_http2_session_get_local_window_size)
  V("sessionGetRemoteWindowSize", bare_http2_session_get_remote_window_size)
  V("sessionGetNextStreamId", bare_http2_session_get_next_stream_id)

  V("submitSettings", bare_http2_submit_settings)
  V("submitRequest", bare_http2_submit_request)
  V("submitResponse", bare_http2_submit_response)
  V("submitHeaders", bare_http2_submit_headers)
  V("submitGoaway", bare_http2_submit_goaway)
  V("submitRstStream", bare_http2_submit_rst_stream)
  V("submitPing", bare_http2_submit_ping)

  V("streamWrite", bare_http2_stream_write)
  V("streamEnd", bare_http2_stream_end)

  V("strerror", bare_http2_strerror)
  V("errorName", bare_http2_error_name)
#undef V

#define V(name, value) \
  err = js_set_property(env, exports, name, static_cast<uint32_t>(value)); \
  assert(err == 0);

  V("NO_ERROR", NGHTTP2_NO_ERROR)
  V("PROTOCOL_ERROR", NGHTTP2_PROTOCOL_ERROR)
  V("INTERNAL_ERROR", NGHTTP2_INTERNAL_ERROR)
  V("FLOW_CONTROL_ERROR", NGHTTP2_FLOW_CONTROL_ERROR)
  V("SETTINGS_TIMEOUT", NGHTTP2_SETTINGS_TIMEOUT)
  V("STREAM_CLOSED", NGHTTP2_STREAM_CLOSED)
  V("FRAME_SIZE_ERROR", NGHTTP2_FRAME_SIZE_ERROR)
  V("REFUSED_STREAM", NGHTTP2_REFUSED_STREAM)
  V("CANCEL", NGHTTP2_CANCEL)
  V("COMPRESSION_ERROR", NGHTTP2_COMPRESSION_ERROR)
  V("CONNECT_ERROR", NGHTTP2_CONNECT_ERROR)
  V("ENHANCE_YOUR_CALM", NGHTTP2_ENHANCE_YOUR_CALM)
  V("INADEQUATE_SECURITY", NGHTTP2_INADEQUATE_SECURITY)
  V("HTTP_1_1_REQUIRED", NGHTTP2_HTTP_1_1_REQUIRED)

  V("SETTINGS_HEADER_TABLE_SIZE", NGHTTP2_SETTINGS_HEADER_TABLE_SIZE)
  V("SETTINGS_ENABLE_PUSH", NGHTTP2_SETTINGS_ENABLE_PUSH)
  V("SETTINGS_MAX_CONCURRENT_STREAMS", NGHTTP2_SETTINGS_MAX_CONCURRENT_STREAMS)
  V("SETTINGS_INITIAL_WINDOW_SIZE", NGHTTP2_SETTINGS_INITIAL_WINDOW_SIZE)
  V("SETTINGS_MAX_FRAME_SIZE", NGHTTP2_SETTINGS_MAX_FRAME_SIZE)
  V("SETTINGS_MAX_HEADER_LIST_SIZE", NGHTTP2_SETTINGS_MAX_HEADER_LIST_SIZE)

  V("HCAT_REQUEST", NGHTTP2_HCAT_REQUEST)
  V("HCAT_HEADERS", NGHTTP2_HCAT_HEADERS)
#undef V

  return exports;
}

BARE_MODULE(bare_http2, bare_http2_exports)
