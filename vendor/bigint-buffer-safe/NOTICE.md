ARX bigint-buffer compatibility patch

This package is derived from the pure-JavaScript conversion behavior of
bigint-buffer 1.1.5 (https://github.com/no2chem/bigint-buffer), published under
the Apache License 2.0.

ARX removed the optional native bindings and install script, added strict
Buffer and bigint type checks, rejected negative and overflowing encodes, and
bounded individual conversions to 1 MiB. It retains the bigint-buffer package
name and public conversion API solely as a drop-in compatibility package for
the official Solana buffer-layout dependency graph.
