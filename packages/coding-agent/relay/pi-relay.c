/* pi-relay: the pane side of a shared Pi host.
 *
 * Attach:  pi-relay <socket> <grant-file>
 * Open:    pi-relay open <socket> <session-file> [--model <provider/model[:thinking]>] [--launcher <path>] [--wait <ms>]
 *
 * "open" sends one line, "open " + JSON {sessionFile, cwd, env, model?}, built from this process's
 * own environment: the environment standalone Pi would have had. The host answers "ok <grant-file>"
 * or "refused <reason>" and closes. The grant is then used exactly like the attach form.
 *
 * Attach sends "<grant> <cols> <rows>\n", then frames [type u8][len u16 BE][payload]:
 * 'd' = input bytes, 'r' = resize (cols u16, rows u16). Host bytes go to stdout unframed.
 * Exit (or kill) closes the socket; the host detaches and the session keeps running.
 *
 * Losing the host: a host that ends a seat on purpose sends GOODBYE as its last bytes. A socket that closes without
 * it means that the host crashed or restarts. A relay started with "open" then keeps its pane: it says so, keeps what
 * is typed (up to MAX_TYPED), and opens the same session again as soon as a host answers. Ctrl+C leaves. That request
 * carries "unloaded": true, which lets the host load an idle session only when it is used. A host may ignore it.
 *
 * A pane runs the same relay for weeks while hosts are replaced, so this protocol must stay compatible: a new host
 * serves old relays.
 *
 * Exit: 0 the pane closed or the host said goodbye, 64 usage, 66 grant, 69 connect, 74 protocol, 75 the host is gone
 * and this relay stopped waiting for it, 77 refused by the host. */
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
	"usage: pi-relay <socket> <grant-file> | pi-relay open <socket> <session-file> [--model <provider/model[:thinking]>] [--launcher <path>] [--wait <ms>]\n";
static const long MAX_REQUEST = 4L * 1024 * 1024;
/* The host's last bytes on a seat it ends on purpose. Terminals ignore this sequence. Same text as RELAY_GOODBYE in protocol.ts. */
static const char GOODBYE[] = "\x1b_pi-relay:bye\x1b\\";
#define GOODBYE_LEN (sizeof GOODBYE - 1)
/* Most input kept while no host answers. */
static const size_t MAX_TYPED = 64 * 1024;
/* Pause between two tries: from RETRY_MIN_MS, doubled up to RETRY_MAX_MS, or up to REFUSED_MAX_MS after a refusal. */
static const long RETRY_MIN_MS = 100, RETRY_MAX_MS = 2000, REFUSED_MAX_MS = 30000;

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

/* Writes a string to the pane. */
static int put(const char *s) { return write_all(1, s, strlen(s)); }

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

/* Builds the line "open {...}\n" that seats this pane's session file. Returns 0, or -1 when it cannot be built. */
static int build_request(struct buf *line, const char *session_file, const char *model) {
	char cwd[4096];
	int bad = 0;
	if (!getcwd(cwd, sizeof cwd)) { perror("pi-relay: getcwd"); return -1; }
	bad = bad || buf_addz(line, "open {\"sessionFile\":\"");
	bad = bad || buf_add_json(line, session_file);
	bad = bad || buf_addz(line, "\",\"cwd\":\"");
	bad = bad || buf_add_json(line, cwd);
	if (model) {
		bad = bad || buf_addz(line, "\",\"model\":\"");
		bad = bad || buf_add_json(line, model);
	}
	bad = bad || buf_addz(line, "\",\"env\":{");
	for (char **entry = environ; *entry && !bad; entry++) {
		const char *eq = strchr(*entry, '=');
		char *key;
		if (!eq || eq == *entry) continue;
		key = strndup(*entry, (size_t)(eq - *entry));
		if (!key) { bad = 1; break; }
		if (line->data[line->len - 1] != '{') bad = bad || buf_add(line, ",", 1);
		bad = bad || buf_add(line, "\"", 1);
		bad = bad || buf_add_json(line, key);
		bad = bad || buf_addz(line, "\":\"");
		bad = bad || buf_add_json(line, eq + 1);
		bad = bad || buf_add(line, "\"", 1);
		free(key);
	}
	bad = bad || buf_addz(line, "}}\n");
	if (bad || (long)line->len > MAX_REQUEST) {
		fputs("pi-relay: open request could not be built or is too large\n", stderr);
		return -1;
	}
	return 0;
}

/* What is typed while no host answers. `waiting` is set after the first attach: before that, input stays in the terminal. */
static struct buf typed;
static int waiting;

/* Keeps one read of input for the next host. A key such as an arrow or Escape was meant for a screen that is gone, so a
 * read that starts with an escape is dropped, except for the markers of a paste. */
static void keep_typed(const char *data, size_t n) {
	if (data[0] == 0x1b && !(n >= 6 && (memcmp(data, "\x1b[200~", 6) == 0 || memcmp(data, "\x1b[201~", 6) == 0))) return;
	if (typed.len + n > MAX_TYPED || buf_add(&typed, data, n)) put("\a");
}

/* Waits up to ms until s is readable; s < 0 waits for the time only. While waiting for a host it also keeps what is typed.
 * Returns 1 when s is readable, 0 when the time is over, -1 when the pane closed or the person pressed Ctrl+C. */
static int wait_for(int s, long ms) {
	long deadline = now_ms() + ms;
	for (;;) {
		struct pollfd fds[2] = { { .fd = s, .events = POLLIN }, { .fd = waiting ? 0 : -1, .events = POLLIN } };
		long left = deadline - now_ms();
		int k = poll(fds, 2, left > 0 ? (int)left : 0);
		if (k < 0 && errno != EINTR) return -1;
		if (k <= 0) { if (now_ms() >= deadline) return 0; continue; }
		if (fds[1].revents) {
			char chunk[4096];
			ssize_t n = read(0, chunk, sizeof chunk);
			if (n <= 0 || memchr(chunk, 3, (size_t)n)) return -1;
			keep_typed(chunk, (size_t)n);
		}
		if (fds[0].revents) return 1;
	}
}

/* The last bytes of the host's stream. A goodbye can arrive in pieces, also right after the first screen. */
static char tail[GOODBYE_LEN];
static size_t tail_len;

static void remember(const char *data, size_t n) {
	size_t keep;
	if (n >= GOODBYE_LEN) { memcpy(tail, data + n - GOODBYE_LEN, GOODBYE_LEN); tail_len = GOODBYE_LEN; return; }
	keep = tail_len + n > GOODBYE_LEN ? GOODBYE_LEN - n : tail_len;
	memmove(tail, tail + tail_len - keep, keep);
	memcpy(tail + keep, data, n);
	tail_len = keep + n;
}

/* One try to reach a host and seat the session. *code is an exit code; `why` holds the reason of a refusal. */
enum { LEFT = -2, FAILED = -1 };

/* Sends the request and returns the grant file (malloc'ed), or NULL with *code set; *code is LEFT when the person left. */
static char *ask_grant(const char *socket_path, const struct buf *request, long wait_ms, char *why, size_t why_len, int *code) {
	char reply[4096];
	char *grant;
	int ready, s = connect_host(socket_path, wait_ms);
	if (s < 0) { snprintf(why, why_len, "connect: %s", strerror(errno)); *code = 69; return NULL; }
	if (write_all(s, request->data, request->len)) { snprintf(why, why_len, "the host closed the connection"); close(s); *code = 74; return NULL; }
	/* A host that restarts seats many panes one after another, so the answer can take minutes. */
	while ((ready = wait_for(s, 60000)) == 0) ;
	if (ready < 0) { close(s); *code = LEFT; return NULL; }
	if (read_line(s, reply, sizeof reply)) {
		close(s);
		snprintf(why, why_len, "host closed without an answer");
		*code = 69;
		return NULL;
	}
	close(s);
	if (strncmp(reply, "ok ", 3) == 0) {
		grant = strdup(reply + 3);
		if (!grant) *code = 74;
		return grant;
	}
	if (strncmp(reply, "refused ", 8) == 0) { snprintf(why, why_len, "%.250s", reply); *code = 77; return NULL; }
	snprintf(why, why_len, "unexpected host answer: %.200s", reply);
	*code = 69;
	return NULL;
}

/* Attaches with a grant and draws the first bytes. Returns the socket, FAILED with *code and `why` set, or LEFT. */
static int attach(const char *socket_path, const char *grant_file, char *why, size_t why_len, int *code) {
	char grant[65] = { 0 }, hello[96], first[8192];
	unsigned cols, rows;
	int g = open(grant_file, O_RDONLY), s, n, ready;
	if (g < 0 || read(g, grant, 64) != 64) {
		snprintf(why, why_len, "grant: %s", strerror(errno));
		if (g >= 0) close(g);
		*code = 66;
		return FAILED;
	}
	close(g);
	s = connect_host(socket_path, 0);
	if (s < 0) { snprintf(why, why_len, "connect: %s", strerror(errno)); *code = 69; return FAILED; }
	get_size(&cols, &rows);
	n = snprintf(hello, sizeof hello, "%s %u %u\n", grant, cols, rows);
	if (write_all(s, hello, (size_t)n)) { snprintf(why, why_len, "the host closed the connection"); close(s); *code = 74; return FAILED; }
	while ((ready = wait_for(s, 60000)) == 0) ;
	if (ready < 0) { close(s); return LEFT; }
	/* The host answers a refused attach in plain text on the socket. A screen starts with an escape. */
	n = (int)read(s, first, sizeof first);
	if (n <= 0) { snprintf(why, why_len, "host closed without a screen"); close(s); *code = 69; return FAILED; }
	if ((size_t)n >= 15 && memcmp(first, "pi-shared-host:", 15) == 0) {
		while (n > 0 && (first[n - 1] == '\n' || first[n - 1] == '\r')) n--;
		snprintf(why, why_len, "%.*s", n, first);
		close(s);
		*code = 77;
		return FAILED;
	}
	if (waiting) put("\r\x1b[2K");
	if (write_all(1, first, (size_t)n)) { close(s); return LEFT; }
	tail_len = 0;
	remember(first, (size_t)n);
	return s;
}

static char shown[512]; /* the waiting line on the screen; empty when there is none */
static void say_nothing(void) { shown[0] = 0; }

/* One line at the bottom of the pane. It is written only when its text changes, so a pane that waits for hours draws nothing. */
static void say(const char *text) {
	char line[512];
	unsigned cols, rows;
	get_size(&cols, &rows);
	snprintf(line, sizeof line, "%s", text);
	/* One row only: a wrapped line could not be erased again. */
	if (cols > 1 && cols - 1 < sizeof line) line[cols - 1] = 0;
	if (strcmp(line, shown) == 0) return;
	/* The first line goes below the old screen, which stays readable. */
	if (!shown[0]) put("\x1b[0m\x1b[?25h\x1b[999;1H\r\n");
	snprintf(shown, sizeof shown, "%s", line);
	put("\r\x1b[2K");
	put(line);
}

/* The host is gone: keep the pane until a host seats the same session again. Returns the new socket, or -1 to leave. */
static int reattach(const char *socket_path, const struct buf *request) {
	char since[16] = "", why[300], text[512];
	time_t now = time(NULL);
	struct tm local;
	long pause = RETRY_MIN_MS;
	if (localtime_r(&now, &local)) strftime(since, sizeof since, "%H:%M", &local);
	srand((unsigned)getpid() ^ (unsigned)now);
	waiting = 1;
	why[0] = 0;
	for (;;) {
		int s = FAILED, code = 0;
		char *grant;
		if (why[0]) snprintf(text, sizeof text, "Pi stopped at %s. Cannot reopen this session yet (%.200s). Still trying. Ctrl+C leaves.", since, why);
		else snprintf(text, sizeof text, "Pi stopped at %s. Waiting for it to restart. Ctrl+C leaves.", since);
		say(text);
		/* Half to all of the pause: the panes of one host must not come back in step. */
		if (wait_for(-1, pause / 2 + rand() % (pause / 2 + 1)) < 0) break;
		grant = ask_grant(socket_path, request, 0, why, sizeof why, &code);
		if (grant) { s = attach(socket_path, grant, why, sizeof why, &code); free(grant); }
		if (s >= 0) { waiting = 0; say_nothing(); return s; }
		if (s == LEFT || code == LEFT) break;
		if (code != 77) why[0] = 0; /* nobody listens yet: the plain message is the useful one */
		pause *= 2;
		if (pause > (code == 77 ? REFUSED_MAX_MS : RETRY_MAX_MS)) pause = code == 77 ? REFUSED_MAX_MS : RETRY_MAX_MS;
	}
	return -1;
}

/* Sends input as frames; one frame holds at most 65535 bytes. */
static int send_input(int s, const char *data, size_t n) {
	while (n > 0) {
		size_t part = n > 32768 ? 32768 : n;
		if (frame(s, 'd', data, part)) return -1;
		data += part; n -= part;
	}
	return 0;
}

/* A launcher opts in with its own executable, never supplied by the host. The 'm' frame
 * advertises support after attach. The server strips NUL from display output, reserving
 * NUL + line for ? (proposal), - (cancel) and ! (writer released). Older hosts ignore m.
 * No key returned by the host can approve a proposal. Read a fresh challenge from this
 * pane, not from the TUI: extensions can submit commands and draw arbitrary text. */
static const char *launcher, *session;
static char approved[512];
static int child;

static int confirm(int s, const char *line) {
	unsigned int random;
	char prompt[640], code[8], answer[8];
	size_t len = 0;
	int fd, ok = 0;
	approved[0] = 0;
	if ((line[0] != 's' && line[0] != 'c') || line[1] != ' ' || !line[2] || strlen(line + 2) >= sizeof approved ||
		strspn(line + 2, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_./-:@~") != strlen(line + 2))
		return frame(s, 'n', "", 0);
	fd = open("/dev/urandom", O_RDONLY);
	if (fd < 0) return frame(s, 'n', "", 0);
	ok = read(fd, &random, sizeof random) == sizeof random;
	close(fd);
	if (!ok) return frame(s, 'n', "", 0);
	child = line[0] == 'c';
	snprintf(code, sizeof code, "%04u", random % 10000);
	snprintf(prompt, sizeof prompt, "\x1b[0m\x1b[?25h\x1b[999;1H\r\nConfirm %s %s: type %s then Enter (Esc cancels)\r\n",
		child ? "child" : "same", line + 2, code);
	if (put(prompt)) return -1;
	for (;;) {
		char c;
		struct pollfd fds[] = { { .fd = 0, .events = POLLIN }, { .fd = s, .events = 0 } };
		int ready = poll(fds, 2, 60000);
		if (ready < 0 && errno == EINTR) continue;
		if (ready <= 0 || fds[1].revents || read(0, &c, 1) != 1) break;
		if (c == '\r' || c == '\n') {
			if (len == strlen(code) && !memcmp(code, answer, len)) {
				strcpy(approved, line + 2);
				return frame(s, 'y', "", 0);
			}
			break;
		}
		if (c == 3 || c == 27 || len == sizeof answer) break;
		answer[len++] = c;
	}
	return frame(s, 'n', "", 0);
}

static void relaunch(char *id) {
	char file[4096], *name = strchr(id, ' ');
	const char *slash = strrchr(session, '/');
	if (!approved[0] || !slash || child != (name != NULL)) goto failed;
	if (name) {
		*name++ = 0;
		/* A child must be a new, visible sibling. No path or argument from a screen. */
		if (*name < '0' || *name > '9' || strchr(name, '/') || strlen(name) < 7 ||
			strcmp(name + strlen(name) - 6, ".jsonl") || strpbrk(name, "\r\n\t ") ||
			snprintf(file, sizeof file, "%.*s%s", (int)(slash - session + 1), session, name) >= (int)sizeof file) goto failed;
		session = file;
	}
	if (strlen(id) != 36 || strspn(id, "0123456789abcdef-") != 36 || setenv("PI_RELAY_HANDOFF", id, 1)) goto failed;
	unsetenv("PI_SEAT_ARGS");
	restore();
	execl(launcher, launcher, "--session", session, "--model", approved, (char *)NULL);
failed:
	fprintf(stderr, "pi-relay: could not reopen. Resume with PI_RELAY_HANDOFF=%s pi --session '%s' --model '%s'\r\n", id, session, approved);
	exit(74);
}

/* Relays until one side ends. Returns 1 when the host went away without a goodbye, 0 otherwise. */
static int relay(int s) {
	struct pollfd fds[2] = { { .fd = 0, .events = POLLIN }, { .fd = s, .events = POLLIN } };
	char buf[8192], control[1024];
	size_t used = 0;
	unsigned cols, rows;
	approved[0] = 0;
	if (launcher && frame(s, 'm', "", 0)) return 1;
	for (;;) {
		if (resized) {
			unsigned char size[4];
			resized = 0;
			get_size(&cols, &rows);
			size[0] = (unsigned char)(cols >> 8); size[1] = (unsigned char)cols;
			size[2] = (unsigned char)(rows >> 8); size[3] = (unsigned char)rows;
			if (frame(s, 'r', size, 4)) return 1;
		}
		fds[0].fd = approved[0] ? -1 : 0;
		if (poll(fds, 2, -1) < 0) { if (errno == EINTR) continue; return 0; }
		if (fds[1].revents) {
			ssize_t k = read(s, buf, sizeof buf);
			if (k <= 0) return !(tail_len == GOODBYE_LEN && memcmp(tail, GOODBYE, GOODBYE_LEN) == 0);
			remember(buf, (size_t)k);
			for (ssize_t i = 0; i < k;) {
				if (used || (launcher && !buf[i])) {
					if (used == sizeof control - 1) return 1;
					control[used++] = buf[i++];
					if (control[used - 1] != '\n') continue;
					control[used - 1] = 0;
					used = 0;
					if (control[1] == '?' && confirm(s, control + 2)) return 1;
					if (control[1] == '-') approved[0] = 0;
					if (control[1] == '!' && approved[0]) { close(s); relaunch(control + 2); }
					fds[0].revents = 0;
				} else {
					char *end = launcher ? memchr(buf + i, 0, (size_t)(k - i)) : NULL;
					size_t n = end ? (size_t)(end - buf - i) : (size_t)(k - i);
					if (write_all(1, buf + i, n)) return 0;
					i += (ssize_t)n;
				}
			}
		}
		if (fds[0].revents && !approved[0]) {
			ssize_t k = read(0, buf, sizeof buf);
			if (k <= 0) return 0;
			if (send_input(s, buf, (size_t)k)) {
				/* The host went away before it could read this: it is kept for the next one. */
				keep_typed(buf, (size_t)k);
				return 1;
			}
		}
	}
}

int main(int argc, char **argv) {
	const char *socket_path;
	char *grant_file = NULL;
	struct buf request = { 0 };
	struct sigaction sa = { 0 };
	char why[300] = "";
	int s, code = 0, can_reopen = 0;

	signal(SIGPIPE, SIG_IGN);
	if (argc >= 4 && strcmp(argv[1], "open") == 0) {
		const char *model = NULL;
		long wait_ms = 0;
		for (int i = 4; i < argc; i++) {
			if (i + 1 < argc && strcmp(argv[i], "--model") == 0) model = argv[++i];
			else if (i + 1 < argc && strcmp(argv[i], "--launcher") == 0) {
				const char *path = argv[++i];
				if (path[0] == '/' && access(path, X_OK) == 0 && isatty(0)) launcher = path;
			}
			else if (i + 1 < argc && strcmp(argv[i], "--wait") == 0) wait_ms = strtol(argv[++i], NULL, 10);
			else { fputs(USAGE, stderr); return 64; }
		}
		socket_path = argv[2];
		session = argv[3];
		if (build_request(&request, session, model)) return 74;
		grant_file = ask_grant(socket_path, &request, wait_ms, why, sizeof why, &code);
		if (!grant_file) { fprintf(stderr, "pi-relay: %s\n", why); return code; }
		can_reopen = 1;
	} else if (argc == 3) {
		socket_path = argv[1];
		grant_file = strdup(argv[2]);
		if (!grant_file) return 74;
	} else { fputs(USAGE, stderr); return 64; }

	s = attach(socket_path, grant_file, why, sizeof why, &code);
	free(grant_file);
	if (s < 0) { fprintf(stderr, code == 77 ? "%s\n" : "pi-relay: %s\n", why); return code ? code : 74; }
	if (isatty(0) && tcgetattr(0, &saved) == 0) {
		struct termios t = saved;
		cfmakeraw(&t);
		tcsetattr(0, TCSAFLUSH, &t);
		raw = 1;
		atexit(restore);
	}
	sa.sa_handler = on_winch; /* no SA_RESTART: poll returns EINTR on resize */
	sigaction(SIGWINCH, &sa, NULL);
	for (;;) {
		if (!raw) launcher = NULL;
		if (!relay(s)) return 0;
		close(s);
		if (can_reopen == 1) {
			/* The request ends with "}\n"; every later one asks for a seat that may stay unloaded. */
			request.len -= 2;
			if (buf_addz(&request, ",\"unloaded\":true}\n")) return 74;
			can_reopen = 2;
		}
		s = can_reopen ? reattach(socket_path, &request) : -1;
		if (s < 0) {
			/* The host could not put the terminal back: leave paste mode, show the cursor, start a new line. */
			put("\x1b[?2004l\x1b[?25h\x1b[0m\r\n");
			return 75;
		}
		if (typed.len && send_input(s, typed.data, typed.len)) continue;
		typed.len = 0;
	}
}
