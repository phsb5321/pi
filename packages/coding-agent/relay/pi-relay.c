/* pi-relay: the pane side of a shared Pi host. Usage: pi-relay <socket> <grant-file>
 * Sends "<grant> <cols> <rows>\n", then frames [type u8][len u16 BE][payload]:
 * 'd' = input bytes, 'r' = resize (cols u16, rows u16). Host bytes go to stdout unframed.
 * Exit (or kill) closes the socket; the host detaches and the session keeps running. */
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
#include <unistd.h>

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

int main(int argc, char **argv) {
	if (argc != 3) { fputs("usage: pi-relay <socket> <grant-file>\n", stderr); return 64; }
	char grant[65] = { 0 };
	int g = open(argv[2], O_RDONLY);
	if (g < 0 || read(g, grant, 64) != 64) { perror("pi-relay: grant"); return 66; }
	close(g);
	int s = socket(AF_UNIX, SOCK_STREAM, 0);
	struct sockaddr_un addr = { .sun_family = AF_UNIX };
	strncpy(addr.sun_path, argv[1], sizeof addr.sun_path - 1);
	if (s < 0 || connect(s, (struct sockaddr *)&addr, sizeof addr) < 0) { perror("pi-relay: connect"); return 69; }
	unsigned cols, rows;
	get_size(&cols, &rows);
	char hello[96];
	int n = snprintf(hello, sizeof hello, "%s %u %u\n", grant, cols, rows);
	if (write_all(s, hello, (size_t)n)) return 74;
	if (isatty(0) && tcgetattr(0, &saved) == 0) {
		struct termios t = saved;
		cfmakeraw(&t);
		tcsetattr(0, TCSAFLUSH, &t);
		raw = 1;
		atexit(restore);
	}
	signal(SIGPIPE, SIG_IGN);
	struct sigaction sa = { 0 };
	sa.sa_handler = on_winch; /* no SA_RESTART: poll returns EINTR on resize */
	sigaction(SIGWINCH, &sa, NULL);
	struct pollfd fds[2] = { { .fd = 0, .events = POLLIN }, { .fd = s, .events = POLLIN } };
	char buf[8192];
	for (;;) {
		if (resized) {
			resized = 0;
			get_size(&cols, &rows);
			unsigned char size[4] = { cols >> 8, cols & 255, rows >> 8, rows & 255 };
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
