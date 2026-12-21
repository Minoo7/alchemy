import base64, json, pathlib, random, struct, zlib
def chunk(tag, data):
    return struct.pack('>I',len(data))+tag+data+struct.pack('>I',zlib.crc32(tag+data))
for i,(w,h) in enumerate([(600,560),(312,2080),(280,300),(300,2175)],1):
    r=random.Random(i)
    png=b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',w,h,8,2,0,0,0))
    png+=chunk(b'IDAT',zlib.compress(b''.join(b'\0'+r.randbytes(w*3) for y in range(h))))+chunk(b'IEND',b'')
    data=base64.b64encode(png).decode()
    pathlib.Path(f'synthetic/{i}.json').write_text(json.dumps({'screenshot':{'data':data},'height':h,'width':w,'title':'quotes " and \\ and 🌎'}))
