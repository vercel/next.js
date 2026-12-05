// A native library with the native imports ABI, for the tests. By function ID: 0 echoes its
// arguments, 1 returns a guest error, 2 panics with a stack, 3 returns a status the host
// doesn't know, without a payload, 4 returns a caller error, and any other ID is an ABI
// mismatch. Async, by function ID, each completing from a thread of its own: 0 echoes its
// arguments, 1 returns a guest error, and 2 panics with a stack; 3 fails before it starts, with
// a caller error, and any other ID is an ABI mismatch. An ABI mismatch's payload is Go's, `{"message": "unknown function ID <id>"}`.
//
// Built with `-DFAIL_INIT`, next_init fails; with `-DOMIT_CALL_ASYNC`, next_call_async is left
// out. fixture_init_calls counts the calls of next_init.
#include <pthread.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
  void *ctx;
  void *(*alloc)(void *ctx, size_t n);
  void (*complete)(void *ctx, uint64_t call_id, int32_t status, uint8_t *out, size_t out_len);
} next_host;

static const next_host *host;
static int32_t init_calls;

int32_t fixture_init_calls(void) { return init_calls; }

int32_t next_init(const next_host *h) {
  init_calls++;
#ifdef FAIL_INIT
  (void)h;
  return 1;
#else
  host = h;
  return 0;
#endif
}

// Output buffers come from the host's allocator, so the host owns and frees them.
static void write_output(uint8_t **out, size_t *out_len, const char *data, size_t len) {
  uint8_t *p = host->alloc(host->ctx, len);
  memcpy(p, data, len);
  *out = p;
  *out_len = len;
}

#define WRITE(s) write_output(out, out_len, s, sizeof(s) - 1)

static int32_t abi_mismatch(uint32_t id, uint8_t **out, size_t *out_len) {
  char message[64];
  int len = snprintf(message, sizeof(message), "{\"message\":\"unknown function ID %u\"}", id);
  write_output(out, out_len, message, (size_t)len);
  return 3;
}

int32_t next_call_sync(uint32_t id, const uint8_t *args, size_t args_len, uint8_t **out,
                       size_t *out_len) {
  if (host == NULL) {
    return 3;
  }
  switch (id) {
  case 0:
    write_output(out, out_len, (const char *)args, args_len);
    return 0;
  case 1:
    WRITE("{\"message\":\"refused\"}");
    return 1;
  case 2:
    WRITE("{\"message\":\"tripped\",\"stack\":\"goroutine 1 [running]\"}");
    return 2;
  case 3:
    return 42;
  case 4:
    WRITE("{\"message\":\"Greet takes 1 argument (name), got 0\"}");
    return 4;
  default:
    return abi_mismatch(id, out, out_len);
  }
}

#ifndef OMIT_CALL_ASYNC
typedef struct {
  uint64_t call_id;
  int32_t status;
  size_t len;
  char data[];
} completion;

static void *complete_later(void *arg) {
  completion *c = arg;
  uint8_t *p = host->alloc(host->ctx, c->len);
  memcpy(p, c->data, c->len);
  host->complete(host->ctx, c->call_id, c->status, p, c->len);
  free(c);
  return NULL;
}

static int32_t start(uint64_t call_id, int32_t status, const char *data, size_t len) {
  completion *c = malloc(sizeof(completion) + len);
  c->call_id = call_id;
  c->status = status;
  c->len = len;
  memcpy(c->data, data, len);
  pthread_t thread;
  if (pthread_create(&thread, NULL, complete_later, c) != 0) {
    free(c);
    return 3;
  }
  pthread_detach(thread);
  return 0;
}

#define START(status, s) start(call_id, status, s, sizeof(s) - 1)

int32_t next_call_async(uint32_t id, const uint8_t *args, size_t args_len, uint64_t call_id,
                        uint8_t **out, size_t *out_len) {
  if (host == NULL) {
    return 3;
  }
  switch (id) {
  case 0:
    return start(call_id, 0, (const char *)args, args_len);
  case 1:
    return START(1, "{\"message\":\"refused later\"}");
  case 2:
    return START(2, "{\"message\":\"tripped later\",\"stack\":\"goroutine 7 [running]\"}");
  case 3:
    WRITE("{\"message\":\"invalid arguments\"}");
    return 4;
  default:
    return abi_mismatch(id, out, out_len);
  }
}
#endif
