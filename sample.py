from reportlab.pdfgen.canvas import Canvas
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
pdfmetrics.registerFont(UnicodeCIDFont('STSong-Light'))
c=Canvas('sample.pdf',pagesize=(600,790))
c.setTitle('Leaf | Reading sample')
def line(y,text,size=13,font='Times-Roman',color='#253833'):
 c.setFillColor(color);c.setFont(font,size);c.drawString(54,y,text)
green='#10685a'
zh='STSong-Light'
line(733,'LEAF    /    READING NOTES                                         01     —     FIELD GUIDE',11,'Helvetica-Bold',green)
c.setFillColor(green);c.rect(54,709,490,2,fill=1,stroke=0)
line(648,'Reading across languages',36,'Times-Bold')
line(609,'从一段双语摘要开始',21,zh,green)
line(551,'ABSTRACT',11,'Helvetica-Bold',green)
for i,t in enumerate(['Infrared and visible images capture different properties of a scene.','The infrared sensor records thermal radiation, while a visible camera','preserves fine textures and color. Combining the two sources can help','a reader locate a warm object against a poorly illuminated background.']):line(516-i*26,t,16)
line(375,'中文摘要',15,zh,green)
for i,t in enumerate(['红外图像与可见光图像记录了同一场景的不同特征。红外传感器记录热辐射，','可见光相机则保留细微的纹理和色彩。结合这两种信息，有助于读者在光照','不足的背景中识别温度较高的物体。']):line(340-i*26,t,14,zh)
c.setFillColor('#ecf5f0');c.roundRect(53,92,492,136,10,stroke=0,fill=1)
for i,t in enumerate(['01    选中上方英文或中文，在右侧点击「翻译」。','02    开启「自动翻译」后，松开鼠标即可获取译文。','03    拖入自己的 PDF，或点击左上角「导入 PDF」。']):line(188-i*33,t,14,zh,green)
line(42,'LEAF    /    Sample text for translation practice',10,'Helvetica',green)
c.save()
