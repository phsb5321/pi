#!/usr/bin/env python3
"""cmd-broker client: run, status, stop, classify, treehash.

Start it as `python3 -I -S cmdb.py ...` (it works without -S too, at twice
the cost).  This file stays tiny on purpose: the main script is compiled on
every start, an imported module comes from its cached byte code.  The work
is in cmdb_client.py.  `os` is not loaded here: see there.
"""
import sys

sys.path.insert(0, __file__.rpartition('/')[0] or '.')
try:
    import cmdb_client
except ImportError:                     # started through a link: the modules lie beside the real file
    import os
    sys.path[0] = os.path.dirname(os.path.realpath(__file__))
    import cmdb_client

cmdb_client.main(sys.argv[1:])
