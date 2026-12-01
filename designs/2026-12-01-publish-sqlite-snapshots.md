# Publishing a downloaded snapshot to SQLite

An existing database can have readers or a sync writer using its WAL. Replacing its inode or removing a destination journal can split clients across database generations and discard a committed transaction.

For an existing destination, use SQLite's writer lock for the whole import. Apply the supported schema migrations, replace the three package data tables, clear the old snapshot's sync receipts and runs, and check each table count before committing. SQLite handles journal recovery and readers see a consistent snapshot. Preserve application-owned tables. A malformed database or a failed write leaves the original data in place.

For a new destination, build and check the same transaction in a private file in the destination directory. Publish the closed database with an atomic no-clobber link. If another publisher wins creation, import through the existing database connection. Clean up only the materializer's private staging directory. Leave orphaned destination journals available for recovery if the database file is missing.
