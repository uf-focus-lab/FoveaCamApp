# Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
"""Generate the depth layers used by the Multi Tracking simulator in Blender 5."""
import sys
from math import sin, cos, pi, asin, atan
from pathlib import Path
import bpy
from mathutils import Vector

out = Path(__file__).resolve().parents[1] / 'app/modules/multi-fovea/simulator'
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = "CYCLES"
scene.cycles.samples = 6
scene.cycles.max_bounces = 3
scene.cycles.use_denoising = True
scene.render.film_transparent = True
scene.render.image_settings.file_format = 'WEBP'
scene.render.image_settings.quality = 95
scene.render.image_settings.color_mode = 'RGBA'
scene.render.resolution_percentage = 100
scene.view_settings.view_transform = 'AgX'
scene.view_settings.look = 'AgX - Medium High Contrast'
scene.world = bpy.data.worlds.new('Window fill')
scene.world.color = (.32, .39, .49)
pitch = asin(.16)
bpy.ops.object.camera_add(rotation=(pi/2-pitch, 0, 0))
cam = scene.camera = bpy.context.object
cam.data.type = 'ORTHO'
cam.data.clip_end = 20000

def light(pos, power, w, h, color):
    bpy.ops.object.light_add(type='AREA', location=pos)
    l = bpy.context.object
    l.rotation_euler = (-Vector(pos)).to_track_quat('-Z', 'Y').to_euler()
    l.data.shape = 'RECTANGLE'
    l.data.size, l.data.size_y = w, h
    l.data.energy, l.data.color = power, color

light((-710,-400,810), 4800000, 490, 330, (1,.85,.66))
light((230,420,800), 6300000, 1230, 250, (.81,.91,1))
light((560,-520,240), 1600000, 120, 550, (.70,.83,1))

def mat(name, color, metal=0, rough=.4):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    surface=m.node_tree.nodes.get('Principled BSDF').inputs
    surface['Base Color'].default_value=(*color,1)
    surface['Metallic'].default_value=metal
    surface['Roughness'].default_value=rough
    return m

black = mat('Anodized', (.022,.026,.033), .64,.32)
rubber = mat('Rubber', (.007,.008,.009))
ink = mat('Ink', (.003,.004,.005),0,.66)
steel = mat('Steel', (.38,.41,.44),.95,.23)
brass = mat('Brass', (.72,.42,.11),.8,.22)
silver = mat('Machined',(.48,.51,.52),.82,.36)
paper = mat('Porcelain', (.78,.76,.68),0,.53)
orange = mat('Amber',(.95,.21,.022),.26,.27)
teal = mat('Petrol',(.012,.11,.15),.42,.27)
glass = mat('Coating', (.009,.026,.043),.7,.14)
parts = []
def finish(m, bevel):
    obj = bpy.context.object
    parts.append(obj)
    obj.data.materials.append(m)
    if bevel:
        bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
        mod=obj.modifiers.new('Edge','BEVEL')
        mod.width=bevel
        mod.segments=3
        mod.harden_normals=True
    return obj

def box(x,y,z,w,d,h,m,b=0):
    bpy.ops.mesh.primitive_cube_add(size=1,location=(x,y,z))
    bpy.context.object.dimensions=(w,d,h)
    return finish(m,b)

def cyl(x,y,z,r,h,m,b=0,front=False,n=64):
    bpy.ops.mesh.primitive_cylinder_add(vertices=n,radius=r,depth=h,location=(x,y,z),rotation=(pi/2 if front else 0,0,0))
    return finish(m,b)

def knob(x,y,z,r,m=steel):
    cyl(x,y,z,r,r*.52,m,.25,True,32)
    cyl(x,y-r*.27,z,r*.56,.1,ink,0,True,6)

def text(x,y,z,body,size,m):
    bpy.ops.object.text_add(location=(x,y,z),rotation=(pi/2,0,0))
    t=finish(m,0).data
    t.body, t.align_x,t.align_y,t.size = body,'CENTER','CENTER',size

def cable(points,r,m):
    bpy.ops.curve.primitive_bezier_curve_add()
    c=finish(m,0).data
    c.dimensions='3D'
    c.bevel_depth=r
    c.bevel_resolution=4
    pts=c.splines[0].bezier_points
    pts.add(len(points)-2)
    for p,co in zip(pts,points):
        p.co=co
        p.handle_left_type=p.handle_right_type='AUTO'

def render(name,cx,cy,w,h,s,eye=0):
    print('Rendering',name,flush=True)
    yaw, pivot = 0, 0
    if eye:
        depth, pivot = {'chart':(5000,29),'ring':(6500,37),'strip':(3800,32)}[name]
        yaw = atan(eye*100/depth)
        name += '-left' if eye < 0 else '-right'
    cam.rotation_euler.z = yaw
    cam.location=(cx+(5000-pivot)*sin(yaw),-pivot-(5000-pivot)*cos(yaw),(cy+5000*sin(pitch))/cos(pitch))
    cam.data.ortho_scale=max(w,h)
    scene.render.resolution_x=int(w*s)
    scene.render.resolution_y=int(h*s)
    scene.render.filepath=str(out/(name+'.webp'))
    bpy.ops.render.render(write_still=True)
    for o in parts:
        bpy.data.objects.remove(o,do_unlink=True)
    parts.clear()

def rail(x,y,width):
    box(x,y,6,width+6,92,12,black,2)
    box(x,y,16,width,74,10,silver,1)
    for dy in [-29,29]:
        box(x,y+dy,24,width,9,6,steel,1)
    box(x,y-38,16,width,2,6,black,.5)
    for side in [-1,1]:
        xx=x+side*width/2
        box(xx,y,19,14,88,36,black,2)
        box(xx,y-46,19,13,5,27,orange,1)
        for zz in [10,28]:
            knob(xx,y-49,zz,3)
    box(x-width/2-34,y,21,53,53,40,black,5)
    for i in range(3):
        box(x-width/2-15-i*16,y,21,4,55,42,silver,1)

if __name__ == '__main__':
    which=sys.argv[sys.argv.index('--')+1:]
    if not which or 'table' in which:
        box(0,-690,-33,1800,2670,66,silver,5)
        # A single combined mesh for the tapped holes in the optical table.
        verts,faces=[],[]
        for x in range(-800,801,34):
            for y in range(-2040,640,34):
                k=len(verts)
                verts.extend((x+3.6*cos(i*pi/8),y+3.6*sin(i*pi/8),.1) for i in range(16))
                faces.append(list(range(k,k+16)))
        mesh=bpy.data.meshes.new('Tapped')
        mesh.from_pydata(verts,[],faces)
        holes=bpy.data.objects.new('Taps',mesh)
        scene.collection.objects.link(holes)
        mesh.materials.append(black)
        parts.append(holes)
        rail(-322,0,394)
        rail(14,350,230)
        rail(308,-600,416)
        cable([(-550,-18,16),(-585,-70,5),(-548,-193,5),(-365,-464,5),(-540,-632,5),(-825,-466,5)],5,rubber)
        cable([(66,-610,17),(-37,-718,6),(76,-928,6),(471,-1172,6),(660,-950,6),(876,-1450,4)],5,rubber)
        cable([(-133,333,16),(-197,234,4),(-80,-94,4),(-104,-541,4),(-13,-932,4),(51,-1234,4),(-129,-2150,4)],4,teal)
        for x,y in [(-616,-968),(-545,-880),(608,-580)]:
            cyl(x,y,30,28,60,black,3)
            cyl(x,y,61,23,4,steel,1)
            cyl(x,y,65,17,5,black,1)
            cyl(x,y,68,13,1,glass)
        render('table',0,-120,1500,500,1.5)

def stand(top):
    box(0,0,32,103,84,11,black,2)
    box(0,0,39,89,72,4,silver,.8)
    box(0,0,45,89,71,9,black,1)
    for i in [-1,1]:
        knob(i*39,-42,32,3)
        for j in [-1,1]:
            cyl(i*33,j*26,50,4,3,steel,.5)
            cyl(i*33,j*26,52,2,1,ink,0,n=6)
    cyl(0,0,55,33,12,black,2)
    cyl(0,0,62,30,3,silver,.5)
    cyl(0,0,72,25,20,black,2)
    cyl(0,0,111,19,70,black,1)
    for z in (78,89,135,144):
        cyl(0,0,z,20,3,steel,.5)
    cyl(0,0,146,20,4,orange,.3)
    cyl(0,0,(top+146)/2,11,top-146,steel,.7)
    cyl(0,0,top-39,15,22,black,1)
    cyl(0,0,top-41,15.5,3,silver,.4)
    cyl(0,-24,122,7,14,steel,1,True)
    knob(0,-33,122,9,black)
    box(0,0,top,43,35,59,black,4)
    cyl(0,-13,top,19,18,steel,1,True)
    for i in range(8):
        box(0,-11.05,161+i*9,7 if i%2 else 4,.2,.7,ink)

def chart():
    stand(292)
    box(0,-22,292,164,10,131,black,4)
    box(0,-27,292,159,2,126,silver,1)
    box(0,-28.3,292,154,1,122,paper,.4)
    for i in [-1,1]:
        for j in [-1,1]:
            knob(i*71,-29,292+j*55,3.5)
    for x in [-56,56]:
        for i in range(11):
            for j in range(3):
                if i%2:
                    box(x,-29,252+i*8+j*1.7,16,.1,1,ink)
                else:
                    for k in range(3):
                        box(x-6+j*5+k*1.5,-29,253+i*8,1,.1,6,ink)
    verts, faces = [], []
    for i in range(40):
        a=i*pi/20
        k=len(verts)
        verts.append((0,-29,292))
        verts.extend((43*cos(b),-29,292+43*sin(b)) for b in (a,a+pi/40))
        faces.append((k,k+1,k+2))
    mesh=bpy.data.meshes.new('Siemens')
    mesh.from_pydata(verts,[],faces)
    star=bpy.data.objects.new('Star',mesh)
    scene.collection.objects.link(star)
    mesh.materials.append(ink)
    parts.append(star)
    cyl(0,-29.2,292,6,.1,ink,0,True)
    cyl(0,-29.3,292,4,.1,orange,0,True)
    text(0,-29,344,'F O V E A   /   M T F    0 1',5,ink)
    for i,m in enumerate([ink,black,steel,silver,orange,brass,teal]):
        box(i*11-33,-29,241,11,.2,7,m)
    for i in [-1,1]:
        box(0,-29,292+i*44,135,.1,.6,ink)

def ring():
    z=(320+37*sin(pitch))/cos(pitch)
    stand(z)
    pcb=mat('Black solder mask',(.011,.018,.021),.1,.68)
    trace=mat('Covered copper',(.029,.043,.046),.24,.55)
    silk=mat('Silkscreen',(.24,.26,.26),0,.72)
    box(0,-26,z,73,9,62,black,2.5)
    box(0,-31.5,z,69,2,58,pcb,.8)
    for side in (-1,1):
        for end in (-1,1):
            knob(29*side,-33,z+24*end,2.3,black)
        box(side*10,-32.6,z,13,.2,1.3,trace)
        for k in range(3):
            box(side*(15+k*2),-32.6,z+5,1,.2,12+k*2,trace)
            box(side*18,-33,z+8-k*4,7,1,2,silk,.15)
            box(side*18,-33.4,z+8-k*4,4.8,1,2.1,rubber,.15)
        for k in range(4):
            box(side*6,-33,z-11-k*2,2.5,.7,1,silk)
    box(0,-33.6,z-14,10,2,9,rubber,.5)
    text(0,-32.7,z+21,'B L I N K   /   0 1',3.8,silk)
    box(0,-34,z,7,3,7,silk,.4)
    cyl(0,-36.25,z,2,1.5,orange,.4,True)
    box(34,-26,z-14,12,12,13,rubber,1)
    cable([(39,-26,z-14),(55,-23,294),(59,8,217),(47,13,85),(20,0,55)],3,rubber)

def strip():
    stand(300)
    box(0,-22,300,168,12,44,black,3)
    box(0,-27,300,159,5,41,teal,1)
    box(0,-30,300,148,3,19,black,1)
    box(0,-31,300,139,2,8,glass,1)
    for i in range(80):
        box((i-39.5)*1.65,-32,300,1.3,1,2.6,paper,.15)
    for i in [-1,1]:
        for j in [-1,1]:
            knob(i*74,-30,300+j*15,2.3)
        box(80*i,-28,300,5,6,38,orange,1)
        for k in range(9):
            box(i*(29+k*4),-30,286,2.6,.5,3.7,black,.2)
        cyl(i*65,-30,315,2,.6,brass,0,True)
    text(0,-30,315,'B L I N K   /   8 0',4,paper)
    text(0,-30,286,'S E R I E S    0 3',3.4,silver)
    cable([(-78,-17,290),(-94,3,250),(-32,7,190),(-7,18,114),(2,11,60)],2.4,orange)
    cable([(76,-18,290),(90,5,232),(16,16,114),(1,12,43)],3,rubber)

for build in (chart,ring,strip):
    for eye in (-1,0,1):
        if not which or build.__name__ in which or (eye and 'eyes' in which):
            build()
            render(build.__name__,0,222,210,416,5,eye)
