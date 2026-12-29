-- A drive is its serial, not its kernel name: sda, sdb, … are handed out anew
-- at every boot, and a host with several disks can come back with them swapped.
-- store/devices.go resolves by serial and moves the name along.
--
-- NULL: a drive whose name another one has taken and that has not been read
-- since, so where it is now, or whether it is still there, is unknown. Every
-- listing leaves it out. The unique index on (host_id, device) stays: at most
-- one drive answers to a name.
ALTER TABLE devices ALTER COLUMN device DROP NOT NULL;

-- Rows from before: a drive that moved on to another name left its old one
-- behind when no other drive took that. A day apart, because two rows with one
-- serial read together are two paths to a disk, not a leftover.
UPDATE devices d
   SET device = NULL
 WHERE d.device IS NOT NULL
   AND d.serial <> ''
   AND EXISTS (
       SELECT 1 FROM devices n
        WHERE n.host_id = d.host_id AND n.serial = d.serial AND n.id <> d.id
          AND n.device IS NOT NULL
          AND n.last_seen > d.last_seen + INTERVAL '1 day');
