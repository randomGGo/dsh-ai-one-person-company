#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

#if defined(__APPLE__)
#include <Carbon/Carbon.h>
extern int renameatx_np(int, const char *, int, const char *, unsigned int);
#ifndef RENAME_EXCL
#define RENAME_EXCL 0x00000004
#endif
static int rename_no_replace(int dirfd, const char *old_name, const char *new_name) {
  return renameatx_np(dirfd, old_name, dirfd, new_name, RENAME_EXCL);
}
#elif defined(__linux__)
#include <linux/fs.h>
#include <sys/syscall.h>
static int rename_no_replace(int dirfd, const char *old_name, const char *new_name) {
  return (int)syscall(SYS_renameat2, dirfd, old_name, dirfd, new_name, RENAME_NOREPLACE);
}
#else
#error "This harness supports Linux and macOS only"
#endif

static void fail(const char *message) {
  perror(message);
  exit(1);
}

static void write_file(int dirfd, const char *name, const char *contents) {
  int fd = openat(dirfd, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
  if (fd < 0) fail("openat fixture");
  size_t length = strlen(contents);
  if (write(fd, contents, length) != (ssize_t)length) fail("write fixture");
  if (close(fd) < 0) fail("close fixture");
}

static ino_t inode_at(int dirfd, const char *name) {
  struct stat st;
  if (fstatat(dirfd, name, &st, AT_SYMLINK_NOFOLLOW) < 0) fail("fstatat");
  return st.st_ino;
}

#if defined(__APPLE__)
static int try_inode_at(int dirfd, const char *name, ino_t *inode) {
  struct stat st;
  if (fstatat(dirfd, name, &st, AT_SYMLINK_NOFOLLOW) < 0) return 0;
  *inode = st.st_ino;
  return 1;
}
#endif

static void swap_name_in_same_uid_child(int dirfd, const char *target, const char *attacker) {
  int start[2], done[2];
  if (pipe(start) < 0 || pipe(done) < 0) fail("pipe race handshake");
  pid_t child = fork();
  if (child < 0) fail("fork same-UID adversary");
  if (child == 0) {
    close(start[1]);
    close(done[0]);
    char signal;
    if (read(start[0], &signal, 1) != 1) _exit(2);
    if (unlinkat(dirfd, target, 0) < 0 || renameat(dirfd, attacker, dirfd, target) < 0) _exit(3);
    uid_t child_uid = getuid();
    if (write(done[1], &child_uid, sizeof(child_uid)) != (ssize_t)sizeof(child_uid)) _exit(4);
    _exit(0);
  }
  close(start[0]);
  close(done[1]);
  if (write(start[1], "x", 1) != 1) fail("start same-UID adversary");
  uid_t child_uid = (uid_t)-1;
  if (read(done[0], &child_uid, sizeof(child_uid)) != (ssize_t)sizeof(child_uid)) fail("wait same-UID adversary");
  int status = 0;
  if (waitpid(child, &status, 0) != child || !WIFEXITED(status) || WEXITSTATUS(status) != 0) {
    fprintf(stderr, "same-UID adversary did not complete swap\n");
    exit(1);
  }
  close(start[1]);
  close(done[0]);
  printf("swap_actor_uid=%lu parent_uid=%lu\n", (unsigned long)child_uid, (unsigned long)getuid());
}

#if defined(__APPLE__)
static void make_path(char *out, size_t capacity, const char *directory, const char *name) {
  int written = snprintf(out, capacity, "%s/%s", directory, name);
  if (written < 0 || (size_t)written >= capacity) {
    fprintf(stderr, "fixture path too long\n");
    exit(1);
  }
}

static void run_fsref_probe(int dirfd, const char *directory) {
  char target[1024], attacker[1024], occupied[1024];
  make_path(target, sizeof(target), directory, "fsref-target.md");
  make_path(attacker, sizeof(attacker), directory, "fsref-attacker.md");
  make_path(occupied, sizeof(occupied), directory, "fsref-occupied.md");
  write_file(dirfd, "fsref-target.md", "reviewed baseline\n");
  write_file(dirfd, "fsref-attacker.md", "same-uid replacement\n");
  write_file(dirfd, "fsref-occupied.md", "existing destination\n");

  FSRef checked_ref;
  Boolean is_directory = 0;
  if (FSPathMakeRef((const UInt8 *)target, &checked_ref, &is_directory) != noErr || is_directory) {
    fprintf(stderr, "FSPathMakeRef failed for checked target\n");
    exit(1);
  }
  ino_t checked_inode = inode_at(dirfd, "fsref-target.md");
  if (renameat(dirfd, "fsref-target.md", dirfd, "fsref-parked.md") < 0) fail("park FSRef checked name");
  if (renameat(dirfd, "fsref-attacker.md", dirfd, "fsref-target.md") < 0) fail("install FSRef replacement");
  ino_t replacement_inode = inode_at(dirfd, "fsref-target.md");

  static const UniChar moved_name[] = {'f','s','r','e','f','-','m','o','v','e','d','.','m','d'};
  FSRef moved_ref;
  OSStatus move_status = FSRenameUnicode(&checked_ref, sizeof(moved_name) / sizeof(moved_name[0]), moved_name,
    kTextEncodingUTF8, &moved_ref);
  ino_t moved_inode = 0, target_inode = 0, parked_inode = 0;
  int moved_exists = try_inode_at(dirfd, "fsref-moved.md", &moved_inode);
  int target_exists = try_inode_at(dirfd, "fsref-target.md", &target_inode);
  int parked_exists = try_inode_at(dirfd, "fsref-parked.md", &parked_inode);
  if (move_status == noErr && moved_exists && moved_inode == checked_inode) {
    puts("fsref_rename=OBSERVED moved_checked_object");
  } else if (move_status == noErr && moved_exists && moved_inode == replacement_inode) {
    puts("fsref_rename=OBSERVED moved_replacement_object");
  } else {
    printf("fsref_rename=OBSERVED status=%d moved=%d:%llu target=%d:%llu parked=%d:%llu\n",
      (int)move_status, moved_exists, (unsigned long long)moved_inode,
      target_exists, (unsigned long long)target_inode, parked_exists, (unsigned long long)parked_inode);
  }

  write_file(dirfd, "fsref-conflict-source.md", "conflict source\n");
  char conflict_source[1024], conflict_destination[1024];
  make_path(conflict_source, sizeof(conflict_source), directory, "fsref-conflict-source.md");
  make_path(conflict_destination, sizeof(conflict_destination), directory, "fsref-occupied.md");
  FSRef source_ref;
  if (FSPathMakeRef((const UInt8 *)conflict_source, &source_ref, &is_directory) != noErr || is_directory) {
    fprintf(stderr, "FSPathMakeRef failed for conflict source\n");
    exit(1);
  }
  FSRef occupied_ref;
  if (FSPathMakeRef((const UInt8 *)conflict_destination, &occupied_ref, &is_directory) != noErr || is_directory) {
    fprintf(stderr, "FSPathMakeRef failed for conflict destination\n");
    exit(1);
  }
  ino_t source_inode = inode_at(dirfd, "fsref-conflict-source.md");
  ino_t occupied_inode = inode_at(dirfd, "fsref-occupied.md");
  static const UniChar occupied_name[] = {'f','s','r','e','f','-','o','c','c','u','p','i','e','d','.','m','d'};
  OSStatus conflict = FSRenameUnicode(&source_ref,
    sizeof(occupied_name) / sizeof(occupied_name[0]), occupied_name, kTextEncodingUTF8, NULL);
  ino_t source_after = 0, occupied_after = 0;
  int source_exists = try_inode_at(dirfd, "fsref-conflict-source.md", &source_after);
  int occupied_exists = try_inode_at(dirfd, "fsref-occupied.md", &occupied_after);
  if (conflict == dupFNErr && source_exists && occupied_exists
      && source_after == source_inode && occupied_after == occupied_inode) {
    puts("fsref_existing_conflict=PASS dupFNErr both_inodes_unchanged");
  } else if (source_exists && occupied_exists && source_after == source_inode && occupied_after == occupied_inode) {
    printf("fsref_existing_conflict=OBSERVED status=%d both_inodes_unchanged\n", (int)conflict);
  } else {
    fprintf(stderr, "FSRenameUnicode existing-destination probe changed an object (status=%d)\n", (int)conflict);
    exit(1);
  }
}
#endif

int main(void) {
  char template[] = "/tmp/d062-posix-race-XXXXXX";
  char *directory = mkdtemp(template);
  if (directory == NULL) fail("mkdtemp");
  int dirfd = open(directory, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (dirfd < 0) fail("open fixture directory");

  write_file(dirfd, "target.md", "reviewed baseline\n");
  write_file(dirfd, "attacker.md", "same-uid replacement\n");
  int checked_fd = openat(dirfd, "target.md", O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
  if (checked_fd < 0) fail("open checked target");
  struct stat checked;
  if (fstat(checked_fd, &checked) < 0) fail("fstat checked target");
  printf("checked_inode=%llu\n", (unsigned long long)checked.st_ino);

#if defined(__linux__)
  char proc_fd[64];
  snprintf(proc_fd, sizeof(proc_fd), "/proc/self/fd/%d", checked_fd);
  if (linkat(AT_FDCWD, proc_fd, dirfd, "pinned.md", AT_SYMLINK_FOLLOW) < 0) {
    fail("linkat fixed fd via procfs");
  }
  if (inode_at(dirfd, "pinned.md") != checked.st_ino) {
    fprintf(stderr, "fd hardlink did not preserve checked inode\n");
    return 1;
  }
  puts("fd_hardlink=PASS same_inode");
#else
  puts("fd_hardlink=UNAVAILABLE Darwin linkat has no Linux AT_EMPTY_PATH equivalent");
#endif

  /* Deterministic same-UID process race: child swaps after fstat and before syscall. */
  swap_name_in_same_uid_child(dirfd, "target.md", "attacker.md");
  ino_t replacement_inode = inode_at(dirfd, "target.md");
  if (replacement_inode == checked.st_ino) {
    fprintf(stderr, "fixture replacement unexpectedly has checked inode\n");
    return 1;
  }
  printf("replacement_inode=%llu\n", (unsigned long long)replacement_inode);

  if (rename_no_replace(dirfd, "target.md", "moved.md") < 0) fail("rename no-replace");
  ino_t moved_inode = inode_at(dirfd, "moved.md");
  printf("rename_noreplace=PASS moved_inode=%llu checked_inode=%llu\n",
    (unsigned long long)moved_inode, (unsigned long long)checked.st_ino);
  if (moved_inode != replacement_inode || moved_inode == checked.st_ino) {
    fprintf(stderr, "rename no-replace did not move replacement as expected\n");
    return 1;
  }

  write_file(dirfd, "conflict-source.md", "source remains\n");
  write_file(dirfd, "occupied.md", "destination remains\n");
  ino_t conflict_source_inode = inode_at(dirfd, "conflict-source.md");
  ino_t occupied_inode = inode_at(dirfd, "occupied.md");
  errno = 0;
  if (rename_no_replace(dirfd, "conflict-source.md", "occupied.md") == 0 || errno != EEXIST
      || inode_at(dirfd, "conflict-source.md") != conflict_source_inode
      || inode_at(dirfd, "occupied.md") != occupied_inode) {
    fprintf(stderr, "no-replace destination conflict changed an object or returned unexpected errno=%d\n", errno);
    return 1;
  }
  puts("rename_noreplace_conflict=PASS EEXIST both_inodes_unchanged");

  /* unlinkat has the same name-only limitation: the synchronized child swap is removed. */
  write_file(dirfd, "unlink-target.md", "checked unlink baseline\n");
  write_file(dirfd, "unlink-attacker.md", "same-uid unlink replacement\n");
  int unlink_checked_fd = openat(dirfd, "unlink-target.md", O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
  if (unlink_checked_fd < 0) fail("open unlink checked target");
  struct stat unlink_checked;
  if (fstat(unlink_checked_fd, &unlink_checked) < 0) fail("fstat unlink checked target");
  ino_t unlink_replacement_inode = inode_at(dirfd, "unlink-attacker.md");
  swap_name_in_same_uid_child(dirfd, "unlink-target.md", "unlink-attacker.md");
  if (unlinkat(dirfd, "unlink-target.md", 0) < 0) fail("unlink swapped target name");
  struct stat still_open;
  if (fstat(unlink_checked_fd, &still_open) < 0 || still_open.st_ino != unlink_checked.st_ino) {
    fprintf(stderr, "unlink race fixture did not preserve checked fd and remove swapped pathname\n");
    return 1;
  }
  ino_t still_open_inode = still_open.st_ino;
  errno = 0;
  if (fstatat(dirfd, "unlink-target.md", &still_open, AT_SYMLINK_NOFOLLOW) == 0 || errno != ENOENT) {
    fprintf(stderr, "unlink race fixture pathname remains or failed unexpectedly (errno=%d)\n", errno);
    return 1;
  }
  printf("conditional_unlink=UNAVAILABLE unlinkat removed replacement_inode=%llu; checked_fd_inode=%llu remains_open\n",
    (unsigned long long)unlink_replacement_inode, (unsigned long long)still_open_inode);
  close(unlink_checked_fd);

#if defined(__APPLE__)
  run_fsref_probe(dirfd, directory);
#endif

  close(checked_fd);
  if (unlinkat(dirfd, "moved.md", 0) < 0) fail("cleanup moved fixture");
  if (unlinkat(dirfd, "pinned.md", 0) < 0 && errno != ENOENT) fail("cleanup pinned fixture");
  if (unlinkat(dirfd, "conflict-source.md", 0) < 0) fail("cleanup conflict source");
  if (unlinkat(dirfd, "occupied.md", 0) < 0) fail("cleanup conflict destination");
  if (unlinkat(dirfd, "unlink-target.md", 0) < 0 && errno != ENOENT) fail("cleanup unlink target");
#if defined(__APPLE__)
  if (unlinkat(dirfd, "fsref-target.md", 0) < 0 && errno != ENOENT) fail("cleanup FSRef replacement");
  if (unlinkat(dirfd, "fsref-parked.md", 0) < 0 && errno != ENOENT) fail("cleanup FSRef parked object");
  if (unlinkat(dirfd, "fsref-moved.md", 0) < 0 && errno != ENOENT) fail("cleanup FSRef moved object");
  if (unlinkat(dirfd, "fsref-occupied.md", 0) < 0) fail("cleanup FSRef destination");
  if (unlinkat(dirfd, "fsref-conflict-source.md", 0) < 0 && errno != ENOENT) fail("cleanup FSRef conflict source");
#endif
  if (close(dirfd) < 0) fail("close fixture directory");
  if (rmdir(directory) < 0) fail("remove fixture directory");
  puts("result=PASS deterministic same-uid pathname race reproduced on synthetic fixture");
  return 0;
}
