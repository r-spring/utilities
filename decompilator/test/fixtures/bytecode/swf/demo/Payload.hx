package demo;

/** Embeds inner.swf as DefineBinaryData, the way loaders hide the real movie. */
@:file("inner.swf")
class Payload extends flash.utils.ByteArray {}
