/* pi-relay: the pane side of a shared Pi host.
 *
 * Attach:  pi-relay <socket> <grant-file>
 * Open:    pi-relay open <socket> <session-file> [--model <provider/model[:thinking]>] [--wait <ms>]
 *
 * "open" sends one line, "open " + JSON {sessionFile, cwd, env, model}, built from this process's
 * own environment: the environment standalone Pi would have had. The host answers "ok <grant-file>"
 * or "refused <reason>" and closes. The grant is then used exactly like the attach form.
 *
 * Attach sends "<grant> <cols> <rows>\n", then frames [type u8][len u16 BE][payload]:
 * 'd' = input bytes, 'r' = resize (cols u16, rows u16). Host bytes go to stdout unframed.
 * Exit (or kill) closes the socket; the host detaches and the session keeps running.
 * Exit: 64 usage, 66 grant, 69 connect, 74 protocol, 77 refused by the host. */
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

static const char USAGE[] =
	"usage: pi-relay <socket> <grant-file> | pi-relay open <socket> <session-file> [--model <provider/model[:thinking]>] [--wait <ms>]\n";
static const long MAX_REQUEST = 4L * 1024 * 1024;

static volatile sig_atomic_t resized;
static struct termios saved;
static int raw;

static void restore(void) { if (raw) tcsetattr(0, TCSAFLUSH, &saved); }
static void on_winch(int sig) { (void)sig; resized = 1; }

static void get_size(unsigned *cols, unsigned *rows) {
	struct winsize w;
	if (ioctl(0, TIOCGWINSZ, &w) == 0 && w.ws_col > 0) { *cols = w.ws_col; *rows = w.ws_row; }
	else { *cols = 80; *rows = 24; }
}

static int write_all(int fd, const void *data, size_t n) {
	const char *p = data;
	while (n > 0) {
		ssize_t k = write(fd, p, n);
		if (k < 0) { if (errno == EINTR) continue; return -1; }
		p += k; n -= (size_t)k;
	}
	return 0;
}

static int frame(int fd, char type, const void *data, size_t len) {
	unsigned char head[3] = { (unsigned char)type, (unsigned char)(len >> 8), (unsigned char)len };
	return write_all(fd, head, 3) || write_all(fd, data, len);
}

struct buf { char *data; size_t len, cap; };

static int buf_add(struct buf *b, const char *s, size_t n) {
	if (b->len + n + 1 > b->cap) {
		size_t cap = b->cap ? b->cap : 4096;
		char *data;
		while (cap < b->len + n + 1) cap *= 2;
		data = realloc(b->data, cap);
		if (!data) return -1;
		b->data = data;
		b->cap = cap;
	}
	memcpy(b->data + b->len, s, n);
	b->len += n;
	b->data[b->len] = 0;
	return 0;
}

static int buf_addz(struct buf *b, const char *s) { return buf_add(b, s, strlen(s)); }

/* Appends s as JSON string content (without quotes): quote, backslash and control bytes are escaped. */
static int buf_add_json(struct buf *b, const char *s) {
	for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
		char part[7];
		size_t n;
		if (*p == '"' || *p == '\\') { part[0] = '\\'; part[1] = (char)*p; n = 2; }
		else if (*p < 0x20) n = (size_t)snprintf(part, sizeof part, "\\u%04x", *p);
		else { part[0] = (char)*p; n = 1; }
		if (buf_add(b, part, n)) return -1;
	}
	return 0;
}

static long now_ms(void) {
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return ts.tv_sec * 1000L + ts.tv_nsec / 1000000L;
}

/* Connects to the host socket. While nobody listens (no host yet, or a crashed one), retries until wait_ms passed. */
static int connect_host(const char *path, long wait_ms) {
	long deadline = now_ms() + wait_ms;
	for (;;) {
		int s = socket(AF_UNIX, SOCK_STREAM, 0);
		int failed = errno;
		if (s >= 0) {
			struct sockaddr_un addr = { .sun_family = AF_UNIX };
			strncpy(addr.sun_path, path, sizeof addr.sun_path - 1);
			if (connect(s, (struct sockaddr *)&addr, sizeof addr) == 0) return s;
			failed = errno;
			close(s);
		}
		errno = failed;
		if ((failed != ECONNREFUSED && failed != ENOENT) || now_ms() >= deadline) return -1;
		usleep(50000);
	}
}

static int read_line(int fd, char *out, size_t cap) {
	size_t len = 0;
	for (;;) {
		char c;
		ssize_t k = read(fd, &c, 1);
		if (k <= 0) return -1;
		if (c == '\n') { out[len] = 0; return 0; }
		if (len + 1 >= cap) return -1;
		out[len++] = c;
	}
}

/* Asks the host to seat this pane's session file. Returns a malloc'ed grant file path, or NULL with *code set. */
static char *open_session(const char *socket_path, const char *session_file, const char *model, long wait_ms, int *code) {
	struct buf request = { 0 }, line = { 0 };
	char cwd[4096], reply[4096];
	int bad = 0, s;
	char *grant;
	if (!getcwd(cwd, sizeof cwd)) { perror("pi-relay: getcwd"); *code = 74; return NULL; }
	bad = bad || buf_addz(&request, "{\"sessionFile\":\"");
	bad = bad || buf_add_json(&request, session_file);
	bad = bad || buf_addz(&request, "\",\"cwd\":\"");
	bad = bad || buf_add_json(&request, cwd);
	bad = bad || buf_addz(&request, "\",\"model\":");
	if (model) {
		bad = bad || buf_add(&request, "\"", 1);
		bad = bad || buf_add_json(&request, model);
		bad = bad || buf_add(&request, "\"", 1);
	} else bad = bad || buf_addz(&request, "null");
	bad = bad || buf_addz(&request, ",\"env\":{");
	for (char **entry = environ; *entry && !bad; entry++) {
		const char *eq = strchr(*entry, '=');
		char *key;
		if (!eq || eq == *entry) continue;
		key = strndup(*entry, (size_t)(eq - *entry));
		if (!key) { bad = 1; break; }
		if (request.data[request.len - 1] != '{') bad = bad || buf_add(&request, ",", 1);
		bad = bad || buf_add(&request, "\"", 1);
		bad = bad || buf_add_json(&request, key);
		bad = bad || buf_addz(&request, "\":\"");
		bad = bad || buf_add_json(&request, eq + 1);
		bad = bad || buf_add(&request, "\"", 1);
		free(key);
	}
	bad = bad || buf_addz(&request, "}}");
	if (bad || (long)request.len > MAX_REQUEST) {
		fputs("pi-relay: open request could not be built or is too large\n", stderr);
		free(request.data);
		*code = 74;
		return NULL;
	}
	s = connect_host(socket_path, wait_ms);
	if (s < 0) { perror("pi-relay: connect"); free(request.data); *code = 69; return NULL; }
	bad = buf_addz(&line, "open ") || buf_add(&line, request.data, request.len) || buf_add(&line, "\n", 1);
	free(request.data);
	if (bad || write_all(s, line.data, line.len)) { free(line.data); close(s); *code = 74; return NULL; }
	free(line.data);
	if (read_line(s, reply, sizeof reply)) {
		close(s);
		fputs("pi-relay: host closed without an answer\n", stderr);
		*code = 69;
		return NULL;
	}
	close(s);
	if (strncmp(reply, "refused ", 8) == 0) { fprintf(stderr, "pi-relay: %s\n", reply); *code = 77; return NULL; }
	if (strncmp(reply, "ok ", 3) != 0) { fprintf(stderr, "pi-relay: unexpected host answer: %s\n", reply); *code = 69; return NULL; }
	grant = strdup(reply + 3);
	if (!grant) *code = 74;
	return grant;
}

int main(int argc, char **argv) {
	const char *socket_path, *grant_file;
	char grant[65] = { 0 };
	char hello[96];
	struct sockaddr_un addr = { .sun_family = AF_UNIX };
	struct sigaction sa = { 0 };
	struct pollfd fds[2] = { { .fd = 0, .events = POLLIN }, { .fd = -1, .events = POLLIN } };
	char buf[8192];
	unsigned cols, rows;
	int g, s, n;

	if (argc >= 4 && strcmp(argv[1], "open") == 0) {
		const char *model = NULL;
		long wait_ms = 0;
		for (int i = 4; i < argc; i++) {
			if (i + 1 < argc && strcmp(argv[i], "--model") == 0) model = argv[++i];
			else if (i + 1 < argc && strcmp(argv[i], "--wait") == 0) wait_ms = strtol(argv[++i], NULL, 10);
			else { fputs(USAGE, stderr); return 64; }
		}
		socket_path = argv[2];
		grant_file = open_session(socket_path, argv[3], model, wait_ms, &g);
		if (!grant_file) return g;
	} else if (argc == 3) {
		socket_path = argv[1];
		grant_file = argv[2];
	} else { fputs(USAGE, stderr); return 64; }

	g = open(grant_file, O_RDONLY);
	if (g < 0 || read(g, grant, 64) != 64) { perror("pi-relay: grant"); return 66; }
	close(g);
	strncpy(addr.sun_path, socket_path, sizeof addr.sun_path - 1);
	s = socket(AF_UNIX, SOCK_STREAM, 0);
	if (s < 0 || connect(s, (struct sockaddr *)&addr, sizeof addr) < 0) { perror("pi-relay: connect"); return 69; }
	get_size(&cols, &rows);
	n = snprintf(hello, sizeof hello, "%s %u %u\n", grant, cols, rows);
	if (write_all(s, hello, (size_t)n)) return 74;
	/* The host answers a refused attach in plain text on the socket. A screen starts with an escape. */
	n = (int)read(s, buf, sizeof buf);
	if (n <= 0) return 69;
	if ((size_t)n >= 15 && memcmp(buf, "pi-shared-host:", 15) == 0) {
		write_all(2, buf, (size_t)n);
		fputs("\n", stderr);
		return 77;
	}
	if (write_all(1, buf, (size_t)n)) return 74;
	if (isatty(0) && tcgetattr(0, &saved) == 0) {
		struct termios t = saved;
		cfmakeraw(&t);
		tcsetattr(0, TCSAFLUSH, &t);
		raw = 1;
		atexit(restore);
	}
	signal(SIGPIPE, SIG_IGN);
	sa.sa_handler = on_winch; /* no SA_RESTART: poll returns EINTR on resize */
	sigaction(SIGWINCH, &sa, NULL);
	fds[1].fd = s;
	for (;;) {
		if (resized) {
			unsigned char size[4];
			resized = 0;
			get_size(&cols, &rows);
			size[0] = (unsigned char)(cols >> 8); size[1] = (unsigned char)cols;
			size[2] = (unsigned char)(rows >> 8); size[3] = (unsigned char)rows;
			if (frame(s, 'r', size, 4)) break;
		}
		if (poll(fds, 2, -1) < 0) { if (errno == EINTR) continue; break; }
		if (fds[1].revents) {
			ssize_t k = read(s, buf, sizeof buf);
			if (k <= 0 || write_all(1, buf, (size_t)k)) break;
		}
		if (fds[0].revents) {
			ssize_t k = read(0, buf, sizeof buf);
			if (k <= 0 || frame(s, 'd', buf, (size_t)k)) break;
		}
	}
	return 0;
}
