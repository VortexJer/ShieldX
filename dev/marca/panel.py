"""popup.html = plantilla + las cuatro piezas del logo. Uso: python dev/marca/panel.py"""
import json, os
A = os.path.dirname(os.path.abspath(__file__))
t = open(os.path.join(A, 'popup.plantilla.html'), encoding='utf8').read()
for k, v in json.load(open(os.path.join(A, 'piezas.json'))).items():
    t = t.replace('{{' + k + '}}', v)
open(os.path.join(A, '..', '..', 'popup.html'), 'w', encoding='utf8').write(t)
