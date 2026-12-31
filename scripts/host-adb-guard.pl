#!/usr/bin/env perl
# Keep a process tree on the host network away from the host's adb server, then exec a command:
#
#   host-adb-guard.pl <port>[,<port>...] <command> [args...]
#   host-adb-guard.pl --check <denied port> <allowed port>   (self-test, see src/host-adb-guard.ts)
#
# Landlock denies TCP connects to the given ports. A seccomp filter turns off the socket features
# Landlock's TCP rule does not cover; programs get the errno of a kernel without the feature.
# Any setup failure exits non-zero without running the command.
use strict;
use warnings FATAL => 'all';
use POSIX ();
use Socket qw(AF_INET SOCK_STREAM inet_aton pack_sockaddr_in);

use constant {
    IPPROTO_SMC => 256, IPPROTO_MPTCP => 262, AF_SMC => 43,
    SOL_TCP => 6, TCP_ULP => 31, MSG_FASTOPEN => 0x20000000,
    ENOENT => 2, ENOSYS => 38, EPROTONOSUPPORT => 93, EOPNOTSUPP => 95,
};

# Syscall numbers. `arch` is the seccomp AUDIT_ARCH value. i386 programs run on x86_64 too.
my %ABI = (
    x86_64 => { arch => 0xC000003E, prctl => 157, socket => 41, setsockopt => 54, sendto => 44,
        sendmsg => 46, sendmmsg => 307 },
    aarch64 => { arch => 0xC00000B7, prctl => 167, socket => 198, setsockopt => 208, sendto => 206,
        sendmsg => 211, sendmmsg => 269 },
    i386 => { arch => 0x40000003, socketcall => 102, socket => 359, setsockopt => 366,
        sendto => 369, sendmsg => 370, sendmmsg => 345 },
);
my $IO_URING_SETUP = 425;    # the same everywhere, like Landlock's 444-446

my $machine = (POSIX::uname())[4];
my $abi = $machine eq 'i386' ? undef : $ABI{$machine};
$abi or die "host-adb-guard: unsupported architecture $machine\n";

if (@ARGV == 3 && $ARGV[0] eq '--check') { check($ARGV[1], $ARGV[2]); exit 0 }

my $ports = shift @ARGV // '';
$ports =~ /^\d+(,\d+)*$/ && @ARGV or die "usage: host-adb-guard.pl <port>[,<port>...] <command>\n";
syscall($abi->{prctl}, 38, 1, 0, 0, 0) == 0 or die "host-adb-guard: no_new_privs: $!\n";
landlock(split /,/, $ports);
seccomp();
exec { $ARGV[0] } @ARGV or die "host-adb-guard: $ARGV[0]: $!\n";

# Landlock has allow rules only: handle TCP connect and allow every other port.
sub landlock {
    my %denied = map { $_ => 1 } @_;
    my $version = syscall(444, 0, 0, 1);
    $version >= 4 or die "host-adb-guard: no Landlock network rules in this kernel\n";
    my $connect_tcp = 2;
    my $fd = syscall(444, pack('QQ', 0, $connect_tcp), 16, 0);
    $fd >= 0 or die "host-adb-guard: Landlock ruleset: $!\n";
    for my $port (grep { !$denied{$_} } 0 .. 65535) {
        syscall(445, $fd, 2, pack('QQ', $connect_tcp, $port), 0) == 0
            or die "host-adb-guard: Landlock rule: $!\n";
    }
    syscall(446, $fd, 0) == 0 or die "host-adb-guard: Landlock: $!\n";
    POSIX::close($fd);
}

sub seccomp {
    my (@code, %label);
    # seccomp_data: nr at 0, arch at 4, args as 64-bit little-endian from 16.
    my $load = sub { push @code, [0x20, undef, undef, $_[0]] };
    my $arg = sub { $load->(16 + 8 * $_[0]) };
    my $ret = sub { $label{ $_[0] } = @code; push @code, [0x06, undef, undef, $_[1]] };
    my %op = (eq => 0x15, ge => 0x35, set => 0x45);
    # Jump to a label when the test holds, else to the other label or on to the next instruction.
    my $if = sub { my ($op, $v, $yes, $no) = @_; push @code, [$op{$op}, $yes, $no, $v] };

    my @abis = $machine eq 'x86_64' ? ('x86_64', 'i386') : ($machine);
    $load->(4);
    for my $i (0 .. $#abis) {
        $if->('eq', $ABI{ $abis[$i] }{arch}, $abis[$i], $i == $#abis ? 'nosys' : undef);
    }
    for my $name (@abis) {
        my $nr = $ABI{$name};
        $label{$name} = @code;
        $load->(0);
        $if->('ge', 0x40000000, 'nosys') if $name eq 'x86_64';    # x32
        $if->('eq', $nr->{socketcall}, 'nosys') if $nr->{socketcall};
        $if->('eq', $IO_URING_SETUP, 'nosys');
        $if->('eq', $nr->{socket}, 'socket');
        $if->('eq', $nr->{setsockopt}, 'setsockopt');
        $if->('eq', $nr->{sendto}, 'flags3');
        $if->('eq', $nr->{sendmmsg}, 'flags3');
        $if->('eq', $nr->{sendmsg}, 'flags2', 'ok');
    }
    $label{socket} = @code;
    $arg->(0);
    $if->('eq', AF_SMC, 'noproto');
    $arg->(2);
    $if->('eq', IPPROTO_SMC, 'noproto');
    $if->('eq', IPPROTO_MPTCP, 'noproto', 'ok');
    $label{setsockopt} = @code;
    $arg->(1);
    $if->('eq', SOL_TCP, undef, 'ok');
    $arg->(2);
    $if->('eq', TCP_ULP, 'noent', 'ok');
    $label{flags3} = @code;
    $arg->(3);
    $if->('set', MSG_FASTOPEN, 'nosupp', 'ok');
    $label{flags2} = @code;
    $arg->(2);
    $if->('set', MSG_FASTOPEN, 'nosupp', 'ok');
    my $errno = 0x00050000;
    $ret->('ok', 0x7fff0000);
    $ret->('nosys', $errno | ENOSYS);
    $ret->('noproto', $errno | EPROTONOSUPPORT);
    $ret->('noent', $errno | ENOENT);
    $ret->('nosupp', $errno | EOPNOTSUPP);

    my $filter = '';
    for my $i (0 .. $#code) {
        my ($op, $yes, $no, $value) = @{ $code[$i] };
        my @jump = map { defined $_ ? $label{$_} - $i - 1 : 0 } $yes, $no;
        $filter .= pack('SCCL', $op, @jump, $value);
    }
    my $program = pack('S x![P] P', scalar @code, $filter);
    syscall($abi->{prctl}, 22, 2, $program, 0, 0) == 0 or die "host-adb-guard: seccomp: $!\n";
}

# Print one line per way that still reaches the denied port, and "blocked" when the allowed port is
# out of reach. A connect still in progress counts as reached; a feature the kernel lacks does not.
sub check {
    my ($denied, $allowed) = @_;
    my $connect = sub {
        my ($port, $domain, $proto) = @_;
        my $fd = syscall($abi->{socket}, $domain, SOCK_STREAM, $proto);
        return 0 if $fd < 0;
        open(my $sock, '+<&=', $fd) or return 1;
        return reached(connect($sock, address($port)));
    };
    my %route = (
        tcp => sub { $connect->($denied, AF_INET, 0) },
        mptcp => sub { $connect->($denied, AF_INET, IPPROTO_MPTCP) },
        smc => sub { $connect->($denied, AF_INET, IPPROTO_SMC) },
        # Fails with EAFNOSUPPORT in a kernel without it, so a socket at all means it is there.
        af_smc => sub { syscall($abi->{socket}, AF_SMC, SOCK_STREAM, 0) >= 0 },
        ulp_smc => sub {
            my $name = 'smc';
            return syscall($abi->{setsockopt}, fileno(tcp()), SOL_TCP, TCP_ULP, $name, 3) == 0;
        },
        fastopen_sendto => sub { reached(defined send(tcp(), 'x', MSG_FASTOPEN, address($denied))) },
        fastopen_sendmsg => sub {
            my ($to, $data) = (address($denied), 'x');
            my $iov = pack('P Q', $data, 1);
            my $msg = pack('P L x4 P Q Q Q l x4', $to, length $to, $iov, 1, 0, 0, 0);
            return reached(syscall($abi->{sendmsg}, fileno(tcp()), $msg, MSG_FASTOPEN) >= 0);
        },
        io_uring => sub { my $params = "\0" x 120; syscall($IO_URING_SETUP, 4, $params) >= 0 },
    );
    for my $name (sort keys %route) { print "$name\n" if $route{$name}->() }
    print "blocked\n" unless $connect->($allowed, AF_INET, 0);
}

sub address { pack_sockaddr_in($_[0], inet_aton('127.0.0.1')) }

my @open;    # keeps the sockets of check() from being closed early

sub tcp {
    socket(my $sock, AF_INET, SOCK_STREAM, 0) or die "host-adb-guard: socket: $!\n";
    push @open, $sock;
    return $sock;
}

sub reached { return $_[0] || $!{EINPROGRESS} ? 1 : 0 }
