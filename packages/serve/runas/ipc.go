//go:build linux

package main

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"slices"
	"strconv"
	"strings"
)

// checkIPC reads only the table headers at startup (id 0, never a slot).
// At a full reap the slot's processes are gone. Refuse reuse while its uid
// owns or created an object, without removing anything from the namespace.
func checkIPC(s sys, id int) error {
	for _, table := range []string{"shm", "sem", "msg"} {
		file, err := s.OpenIPC(table)
		if err == nil {
			err = checkIPCTable(file, id)
			file.Close()
		}
		if err != nil {
			return fmt.Errorf("SysV IPC %s: %w", table, err)
		}
	}
	return nil
}

func checkIPCTable(r io.Reader, id int) error {
	rows := bufio.NewScanner(r)
	if !rows.Scan() {
		if err := rows.Err(); err != nil {
			return err
		}
		return errors.New("missing header")
	}
	header := strings.Fields(rows.Text())
	owner, creator := slices.Index(header, "uid"), slices.Index(header, "cuid")
	if owner < 0 || creator < 0 {
		return errors.New("missing uid or cuid column")
	}
	if id == 0 {
		return nil
	}
	for rows.Scan() {
		fields := strings.Fields(rows.Text())
		if len(fields) != len(header) {
			return errors.New("incomplete row")
		}
		for _, column := range []int{owner, creator} {
			uid, err := strconv.ParseUint(fields[column], 10, 32)
			if err != nil {
				return errors.New("invalid uid or cuid")
			}
			if uid == uint64(id) {
				return fmt.Errorf("an object remains for uid %d", id)
			}
		}
	}
	return rows.Err()
}
