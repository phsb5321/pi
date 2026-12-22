/** The first member of every status reply of a shared host: a probe counts a peer as a host only when it answers with exactly this protocol token. */
export const SHARED_HOST_PROTOCOL = "pi-shared-host/1";

/**
 * The last bytes a host sends to a relay whose seat it ends on purpose; the relay then exits 0. A socket that closes without it
 * means that the host went away, and the relay waits for the next one. Terminals ignore the sequence. Same text as GOODBYE in
 * relay/pi-relay.c.
 */
export const RELAY_GOODBYE = "\x1b_pi-relay:bye\x1b\\";
