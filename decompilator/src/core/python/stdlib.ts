/**
 * Top-level names of Python's standard library (sys.stdlib_module_names of 3.13,
 * plus modules that older versions and Python 2 had). A frozen program carries
 * hundreds of these; they are Python's own code, so they are kept as bytecode and
 * not decompiled unless asked.
 */
const NAMES = `
__future__ __main__ _abc _aix_support _android_support _apple_support _ast _asyncio _bisect _blake2 _bootlocale
_bootsubprocess _bz2 _codecs _codecs_cn _codecs_hk _codecs_iso2022 _codecs_jp _codecs_kr _codecs_tw _collections
_collections_abc _colorize _compat_pickle _compression _contextvars _crypt _csv _ctypes _curses _curses_panel
_datetime _dbm _decimal _dummy_thread _elementtree _frozen_importlib _frozen_importlib_external _functools _gdbm
_hashlib _heapq _imp _interpchannels _interpqueues _interpreters _io _ios_support _json _locale _lsprof _lzma
_markupbase _md5 _msi _multibytecodec _multiprocessing _opcode _opcode_metadata _operator _osx_support _overlapped
_pickle _posixshmem _posixsubprocess _py_abc _py_warnings _pydatetime _pydecimal _pyio _pylong _pyrepl _queue
_random _scproxy _sha1 _sha2 _sha256 _sha3 _sha512 _signal _sitebuiltins _socket _sqlite3 _sre _ssl _stat
_statistics _string _strptime _struct _suggestions _symtable _sysconfig _sysconfigdata _thread _threading_local
_tkinter _tokenize _tracemalloc _typing _uuid _warnings _weakref _weakrefset _winapi _wmi _zoneinfo _zstd
abc aifc annotationlib antigravity argparse array ast asynchat asyncio asyncore atexit audioop base64 bdb
binascii binhex bisect builtins bz2 cProfile calendar cgi cgitb chunk cmath cmd code codecs codeop collections
colorsys compileall compression concurrent configparser contextlib contextvars copy copyreg crypt csv ctypes
curses dataclasses datetime dbm decimal difflib dis distutils doctest dummy_threading email encodings ensurepip
enum errno faulthandler fcntl filecmp fileinput fnmatch formatter fractions ftplib functools gc genericpath getopt
getpass gettext glob graphlib grp gzip hashlib heapq hmac html http idlelib imaplib imghdr imp importlib inspect
io ipaddress itertools json keyword lib2to3 linecache locale logging lzma macpath mailbox mailcap marshal math
mimetypes mmap modulefinder msilib msvcrt multiprocessing netrc nis nntplib nt ntpath nturl2path numbers opcode
operator optparse os ossaudiodev parser pathlib pdb pickle pickletools pipes pkgutil platform plistlib poplib
posix posixpath pprint profile pstats pty pwd py_compile pyclbr pydoc pydoc_data pyexpat queue quopri random re
readline reprlib resource rlcompleter runpy sched secrets select selectors shelve shlex shutil signal site
smtpd smtplib sndhdr socket socketserver spwd sqlite3 sre_compile sre_constants sre_parse ssl stat statistics
string stringprep struct subprocess sunau symbol symtable sys sysconfig syslog tabnanny tarfile telnetlib
tempfile termios textwrap this threading time timeit tkinter token tokenize tomllib trace traceback tracemalloc
tty turtle turtledemo types typing unicodedata unittest urllib uu uuid venv warnings wave weakref webbrowser
winreg winsound wsgiref xdrlib xml xmlrpc zipapp zipfile zipimport zlib zoneinfo
__builtin__ _LWPCookieJar _MozillaCookieJar _abcoll _winreg BaseHTTPServer Bastion CGIHTTPServer ConfigParser
Cookie DocXMLRPCServer HTMLParser MimeWriter Queue SimpleHTTPServer SimpleXMLRPCServer SocketServer StringIO
UserDict UserList UserString anydbm cPickle cStringIO commands compiler cookielib copy_reg dircache dummy_thread
exceptions fpformat future_builtins htmlentitydefs htmllib httplib ihooks imageop imputil markupbase md5 mhlib
mimetools mimify multifile mutex new os2emxpath popen2 posixfile repr rexec rfc822 robotparser sets sgmllib sha
sre statvfs stringold sunaudio thread toaiff urllib2 urlparse user whichdb xmllib xmlrpclib
`;

const STDLIB = new Set(NAMES.split(/\s+/).filter(Boolean));

/** True for a module of Python's standard library ("json", "json.decoder", "encodings.utf_8"). */
export function isStdlibModule(name: string): boolean {
  return STDLIB.has(name.split('.')[0] ?? name);
}

/** PyInstaller's own loader modules and runtime hooks. */
export function isPyInstallerInternal(name: string): boolean {
  return /^(pyimod\d|pyiboot\d|pyi_rth_|_pyi_|pyi_splash|_pyinstaller_hooks|pyi_os_path|pyi_archive|pyi_importers|_pyi_bootstrap|pyi_carchive)/.test(name);
}
