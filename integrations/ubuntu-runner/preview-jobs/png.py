"""Minimal validator for the runner's non-interlaced 8-bit RGB(A) Chromium captures."""
import zlib

def verify_png(image, width):
    if image[:8]!=b'\x89PNG\r\n\x1a\n':
        raise ValueError('png signature')
    pos=8
    stride=0
    data=bytearray()
    while pos+12<=len(image):
        size=int.from_bytes(image[pos:pos+4],'big')
        tag=image[pos+4:pos+8]
        end=pos+8+size
        body=image[pos+8:end]
        if end+4>len(image) or zlib.crc32(tag+body)!=int.from_bytes(image[end:end+4],'big'):
            raise ValueError('png checksum')
        if tag==b'IHDR' and pos==8 and size==13:
            height=int.from_bytes(body[4:8],'big')
            if int.from_bytes(body[:4],'big')!=width or not 1<=height<=4096 or body[8:] not in (b'\x08\x02\0\0\0',b'\x08\x06\0\0\0'):
                raise ValueError('png dimensions')
            stride=1+width*(3 if body[9]==2 else 4)
        elif tag==b'IDAT' and stride:
            data.extend(body)
        elif tag==b'IEND' and stride and data and not size and end+4==len(image):
            stream=zlib.decompressobj()
            pixels=stream.decompress(data,height*stride+1)
            if (not stream.eof or stream.unused_data or len(pixels)!=height*stride or
                    any(x>4 for x in pixels[::stride])):
                raise ValueError('png pixels')
            return
        elif tag not in (b'sRGB',b'gAMA',b'cHRM',b'pHYs') or not stride:
            raise ValueError('unexpected png chunk')
        pos=end+4
    raise ValueError('incomplete png')
