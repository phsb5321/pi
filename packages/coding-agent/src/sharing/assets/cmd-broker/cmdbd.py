#!/usr/bin/env python3
"""cmd-broker daemon.  Start it as `python3 -I cmdbd.py ...`; it stays in the
foreground.  The work is in cmdb_daemon.py."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))

import cmdb_daemon  # noqa: E402

sys.exit(cmdb_daemon.main(sys.argv[1:]))
